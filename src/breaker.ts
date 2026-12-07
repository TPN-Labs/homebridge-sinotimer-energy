import type { API, ClusterStateMap, Logging, MatterAccessory, MatterAccessoryPart, MatterAPI } from 'homebridge';

import type { DeviceConfig } from './config.js';
import { decodeFault, decodePhase, type PhaseReading, PowerScale } from './decode.js';
import { EnergyMeter, type EnergySnapshot } from './energyMeter.js';
import { PLUGIN_NAME } from './settings.js';
import { type Dps, errorText, type Link, type LinkOptions, TuyaLink } from './tuyaLink.js';

/** Matter wants energy events at a measured pace, not on every reading. */
const ENERGY_PUSH_MS = 60_000;
/** Power readings are pushed at most this often (matter.js throttles reports to ~10 s anyway). */
const POWER_PUSH_MS = 2_000;
/** How often the energy counters are written to the accessory cache. */
const PERSIST_MS = 10 * 60_000;

const TEMPERATURE_PART = 'temperature';

/**
 * Apple Home has no tile for volts or amps, so with exposeReadings these parts carry them as
 * sensors it does show: one lux per volt, and one degree per amp or per kilowatt.
 */
type ReadingPart = 'voltage' | 'current' | 'power';
const READING_PARTS: readonly ReadingPart[] = ['voltage', 'current', 'power'];
/** Matter illuminance is 10000 × log10(lux) + 1, at most 0xFFFE. */
const MAX_ILLUMINANCE = 0xfffe;
/** Amps and kilowatts go in 0.01 °C units, kept within 0–100 so Apple's temperature range takes them. */
const MAX_READING_TEMPERATURE = 10_000;

/** One lux per volt, in Matter's log scale (0 is "too low to measure"). */
export function voltsToIlluminance(volts: number): number {
  return volts >= 1 ? Math.min(MAX_ILLUMINANCE, Math.round(10_000 * Math.log10(volts) + 1)) : 0;
}

const hundredths = (value: number): number => Math.min(MAX_READING_TEMPERATURE, Math.max(0, Math.round(value * 100)));

/** What the plugin keeps in the accessory's context. */
export interface BreakerContext {
  deviceId: string;
  energy?: EnergySnapshot;
  powerScale?: number;
  [key: string]: unknown;
}

/** Power reading in Matter units: mV, mA, mW. */
interface PowerState {
  voltage: number;
  activeCurrent: number;
  activePower: number;
}

const NO_POWER = { voltage: null, activeCurrent: null, activePower: null } as const;

/** Overrides for tests. */
export interface BreakerTesting {
  linkFactory?: (opts: LinkOptions) => Link;
  now?: () => number;
}

export interface BreakerDeps extends BreakerTesting {
  api: API;
  log: Logging;
  /** Normalized device config (see config.ts). */
  device: DeviceConfig;
  /** The accessory restored from the cache, if any. */
  cached?: MatterAccessory | undefined;
}

/**
 * One SVP-688W: its Matter accessory and its Tuya connection.
 */
export class Breaker {
  readonly matter: MatterAPI;
  readonly log: Logging;
  readonly cfg: DeviceConfig;
  readonly name: string;
  readonly uuid: string;
  readonly context: BreakerContext;
  readonly meter: EnergyMeter;
  readonly scale: PowerScale;
  readonly link: Link;
  private readonly now: () => number;

  private on: boolean | null;
  /** Last reading in mV, mA, mW. */
  private power: PowerState | null = null;
  private lastPowerPush = 0;
  private powerTimer: NodeJS.Timeout | undefined;
  private lastFault: number | null = null;
  private lastTemperature: number | null = null;
  private lastLeakage: number | null = null;
  /** The last power reading sent, to skip identical ones. */
  private pushedPower: PowerState | null = null;
  /** The last value sent to each reading part (undefined: nothing sent yet). */
  private readings: Record<ReadingPart, number | null | undefined> = { voltage: undefined, current: undefined, power: undefined };
  private energySeen = false;
  private stopping = false;
  private timers: NodeJS.Timeout[] = [];

  constructor({ api, log, device, cached, linkFactory, now }: BreakerDeps) {
    if (!api.matter) {
      throw new Error('Matter is not enabled on this bridge');
    }
    this.matter = api.matter;
    this.log = log;
    this.cfg = device;
    this.name = device.name;
    this.now = now ?? Date.now;
    this.uuid = this.matter.uuid.generate(`${PLUGIN_NAME}:${device.id}`);

    const context = (cached?.context ?? {}) as Partial<BreakerContext>;
    this.context = { ...context, deviceId: context.deviceId ?? device.id };
    this.meter = new EnergyMeter(context.energy, { maxGapMs: Math.max(120_000, device.pollInterval * 3000) });
    this.scale = new PowerScale(device.powerScale, context.powerScale);

    const cachedOn = cached?.clusters?.onOff?.onOff;
    this.on = typeof cachedOn === 'boolean' ? cachedOn : null;

    const makeLink = linkFactory ?? ((opts: LinkOptions) => new TuyaLink(opts));
    this.link = makeLink({
      id: device.id,
      key: device.key,
      ip: device.ip,
      port: device.port,
      version: device.protocolVersion,
      pollInterval: device.pollInterval,
      log,
      name: device.name,
    });
  }

  /** The Matter accessory to register. */
  accessory(): MatterAccessory<BreakerContext> {
    const T = this.matter.deviceTypes;
    const accessory: MatterAccessory<BreakerContext> = {
      UUID: this.uuid,
      displayName: this.name,
      // Apple Home shows live watts on outlets only, so the breaker is an On/Off Plug-in Unit.
      deviceType: T.OnOffOutlet,
      serialNumber: this.cfg.id,
      manufacturer: this.cfg.manufacturer,
      model: this.cfg.model,
      context: this.context,
      clusters: {
        onOff: { onOff: this.on ?? false },
        // Declaring these is what makes Homebridge add the electrical sensor clusters.
        electricalPowerMeasurement: { ...NO_POWER },
        electricalEnergyMeasurement: { cumulativeEnergyImported: null, periodicEnergyImported: null },
      },
      handlers: {
        onOff: {
          on: () => this.#switch(true),
          off: () => this.#switch(false),
          toggle: () => this.#switch(!this.on),
        },
      },
    };
    const parts: MatterAccessoryPart[] = [];
    if (this.cfg.exposeTemperature) {
      parts.push({
        id: TEMPERATURE_PART,
        displayName: `${this.name} Temperature`,
        deviceType: T.TemperatureSensor,
        clusters: { temperatureMeasurement: { measuredValue: null, minMeasuredValue: -4000, maxMeasuredValue: 12500 } },
      });
    }
    if (this.cfg.exposeReadings) {
      // A new object per part: Homebridge keeps each part's state on its cluster objects.
      const asTemperature = () => ({ temperatureMeasurement: { measuredValue: null, minMeasuredValue: 0, maxMeasuredValue: MAX_READING_TEMPERATURE } });
      parts.push(
        {
          id: 'voltage',
          displayName: 'Voltage (V)',
          deviceType: T.LightSensor,
          clusters: { illuminanceMeasurement: { measuredValue: null, minMeasuredValue: 1, maxMeasuredValue: MAX_ILLUMINANCE } },
        },
        { id: 'current', displayName: 'Current (A)', deviceType: T.TemperatureSensor, clusters: asTemperature() },
        { id: 'power', displayName: 'Power (kW)', deviceType: T.TemperatureSensor, clusters: asTemperature() },
      );
    }
    if (parts.length) {
      accessory.parts = parts;
    }
    return accessory;
  }

  /** Call once the accessory is registered. */
  start(): void {
    this.link.on('dps', (dps) => this.#onDps(dps));
    this.link.on('disconnected', () => this.#onOffline());
    this.#every(ENERGY_PUSH_MS, () => this.#pushEnergy());
    this.#every(PERSIST_MS, () => void this.persist());
    // A restored accessory still holds the last run's readings: they are not current any more.
    void this.#update('electricalPowerMeasurement', { ...NO_POWER });
    this.#pushReadings(null);
    this.link.start();
  }

  stop(): void {
    this.stopping = true;
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers = [];
    clearTimeout(this.powerTimer);
    this.link.stop();
  }

  /** Saves the energy counters with the accessory, so the total survives restarts. */
  persist(): Promise<void> {
    this.context.energy = this.meter.snapshot();
    if (this.scale.fixed === null && this.scale.settled) {
      this.context.powerScale = this.scale.wattsPerUnit;
    }
    // Homebridge matches the accessory by UUID and takes the fields given; only the context changes here.
    const update = { UUID: this.uuid, context: this.context } as Pick<MatterAccessory, 'UUID' | 'context'>;
    return this.matter
      .updatePlatformAccessories([update as MatterAccessory])
      .catch((error: unknown) => this.log.debug(`[${this.name}] could not save state: ${errorText(error)}`));
  }

  async #switch(value: boolean): Promise<void> {
    const S = this.matter.status;
    if (!value && !this.cfg.allowTurnOff) {
      this.log.warn(`[${this.name}] turn-off request refused (allowTurnOff is false)`);
      throw new S.InvalidAction('Turning this breaker off is disabled in the plugin settings');
    }
    if (!this.link.connected) {
      throw new S.Failure('The breaker is not reachable');
    }
    try {
      await this.link.set(this.cfg.dps.switch, value);
    } catch (error) {
      this.log.error(`[${this.name}] switching ${value ? 'on' : 'off'} failed: ${errorText(error)}`);
      throw new S.Failure('The breaker did not take the command');
    }
    this.on = value;
    this.log.info(`[${this.name}] switched ${value ? 'on' : 'off'}`);
  }

  #onDps(dps: Dps): void {
    const dp = this.cfg.dps;
    const has = (id: number): boolean => Object.hasOwn(dps, String(id));
    const switchValue = dps[dp.switch];
    const energy = dps[dp.energy];
    const temperature = dps[dp.temperature];
    const leakage = dps[dp.leakage];

    if (has(dp.switch) && typeof switchValue === 'boolean' && switchValue !== this.on) {
      this.on = switchValue;
      this.log.info(`[${this.name}] is ${this.on ? 'on' : 'off'}`);
      void this.#update('onOff', { onOff: this.on });
    }

    if (has(dp.phase)) {
      const phase = decodePhase(dps[dp.phase]);
      if (phase) {
        this.#onPhase(phase);
      } else {
        this.log.debug(`[${this.name}] unreadable phase value: ${JSON.stringify(dps[dp.phase])}`);
      }
    }

    if (has(dp.energy) && typeof energy === 'number') {
      const resetsBefore = this.meter.resets;
      this.meter.observeDeviceTotal(Math.round(energy * this.cfg.energyScale * 1_000_000), this.now());
      if (this.meter.resets !== resetsBefore) {
        this.log.info(`[${this.name}] the breaker's energy counter was cleared; the earlier total is kept`);
        void this.persist();
        const cumulative = this.meter.cumulative();
        if (this.link.connected && cumulative !== null) {
          void this.#update('electricalEnergyMeasurement', { cumulativeEnergyImported: { energy: cumulative } });
        }
      }
      if (!this.energySeen) {
        this.energySeen = true;
        this.#pushEnergy();
      }
    }

    if (this.cfg.exposeTemperature && has(dp.temperature) && typeof temperature === 'number') {
      const measuredValue = Math.round(temperature * 100);
      if (measuredValue !== this.lastTemperature) {
        this.lastTemperature = measuredValue;
        void this.#update('temperatureMeasurement', { measuredValue }, TEMPERATURE_PART);
      }
    }

    if (has(dp.fault)) {
      const fault = decodeFault(dps[dp.fault]);
      if (fault !== null && fault !== this.lastFault) {
        if (fault) {
          this.log.warn(`[${this.name}] breaker reports a fault (bitmap 0x${fault.toString(16)}); see the Tuya app for which protection tripped`);
        } else if (this.lastFault) {
          this.log.info(`[${this.name}] fault cleared`);
        }
        this.lastFault = fault;
      }
    }

    if (has(dp.leakage) && typeof leakage === 'number' && leakage !== this.lastLeakage) {
      this.lastLeakage = leakage;
      this.log.debug(`[${this.name}] leakage current ${this.lastLeakage} mA`);
    }
  }

  #onPhase(phase: PhaseReading): void {
    const { watts, changed } = this.scale.convert(phase);
    if (changed) {
      this.log.warn(`[${this.name}] power scale corrected to ${this.scale.wattsPerUnit} W per unit from voltage × current; set "powerScale" to fix it`);
      void this.persist();
    }
    this.meter.observePower(watts, this.now());
    this.power = {
      voltage: Math.round(phase.voltage * 1000),
      activeCurrent: Math.round(phase.current * 1000),
      activePower: Math.round(watts * 1000),
    };
    this.#schedulePowerPush();
  }

  #schedulePowerPush(): void {
    if (this.powerTimer) {
      return;
    }
    const wait = Math.max(0, this.lastPowerPush + POWER_PUSH_MS - this.now());
    this.powerTimer = setTimeout(() => {
      this.powerTimer = undefined;
      const power = this.power;
      const pushed = this.pushedPower;
      const same = pushed !== null && power !== null
        && pushed.voltage === power.voltage
        && pushed.activeCurrent === power.activeCurrent
        && pushed.activePower === power.activePower;
      if (power && !same) {
        this.lastPowerPush = this.now();
        this.pushedPower = power;
        void this.#update('electricalPowerMeasurement', power);
        this.#pushReadings(power);
      }
    }, wait);
    this.powerTimer.unref();
  }

  /** Sends each reading part's value when it changed; null (no measurement) when offline. */
  #pushReadings(power: PowerState | null): void {
    if (!this.cfg.exposeReadings) {
      return;
    }
    const values: Record<ReadingPart, number | null> = power
      ? {
          voltage: voltsToIlluminance(power.voltage / 1000),
          current: hundredths(power.activeCurrent / 1000), // A
          power: hundredths(power.activePower / 1_000_000), // kW
        }
      : { voltage: null, current: null, power: null };
    for (const part of READING_PARTS) {
      const measuredValue = values[part];
      if (measuredValue === this.readings[part]) {
        continue;
      }
      this.readings[part] = measuredValue;
      if (part === 'voltage') {
        void this.#update('illuminanceMeasurement', { measuredValue }, part);
      } else {
        void this.#update('temperatureMeasurement', { measuredValue }, part);
      }
    }
  }

  #pushEnergy(): void {
    if (!this.link.connected) {
      return;
    }
    const attributes: Partial<ClusterStateMap['electricalEnergyMeasurement']> = {};
    const cumulative = this.meter.cumulative();
    if (cumulative !== null) {
      attributes.cumulativeEnergyImported = { energy: cumulative };
    }
    const period = this.meter.takePeriod(this.now());
    if (period) {
      attributes.periodicEnergyImported = period;
    }
    if (Object.keys(attributes).length) {
      void this.#update('electricalEnergyMeasurement', attributes);
    }
  }

  #onOffline(): void {
    this.meter.markGap();
    clearTimeout(this.powerTimer);
    this.powerTimer = undefined;
    this.power = null;
    this.pushedPower = null;
    if (this.stopping) {
      return; // shutting down: the platform saves once
    }
    // null is Matter's "no measurement available".
    void this.#update('electricalPowerMeasurement', { ...NO_POWER });
    this.#pushReadings(null);
    void this.persist();
  }

  #update<K extends keyof ClusterStateMap>(cluster: K, attributes: Partial<ClusterStateMap[K]>, partId?: string): Promise<void> {
    return Promise.resolve(this.matter.updateAccessoryState(this.uuid, cluster, attributes, partId))
      .catch((error: unknown) => this.log.debug(`[${this.name}] ${cluster} update failed: ${errorText(error)}`));
  }

  #every(ms: number, fn: () => void): void {
    const timer = setInterval(fn, ms);
    timer.unref();
    this.timers.push(timer);
  }
}
