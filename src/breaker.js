import { decodeFault, decodePhase, PowerScale } from './decode.js';
import { EnergyMeter } from './energyMeter.js';
import { PLUGIN_NAME } from './settings.js';
import { TuyaLink } from './tuyaLink.js';

/** Matter wants energy events at a measured pace, not on every reading. */
const ENERGY_PUSH_MS = 60_000;
/** Power readings are pushed at most this often (matter.js throttles reports to ~10 s anyway). */
const POWER_PUSH_MS = 2_000;
/** How often the energy counters are written to the accessory cache. */
const PERSIST_MS = 10 * 60_000;

const TEMPERATURE_PART = 'temperature';

/**
 * One SVP-688W: its Matter accessory and its Tuya connection.
 */
export class Breaker {
  /**
   * @param {object} deps
   * @param {import('homebridge').API} deps.api
   * @param {import('homebridge').Logging} deps.log
   * @param {object} deps.device normalized device config (see config.js)
   * @param {object} [deps.cached] the accessory restored from the cache, if any
   * @param {(opts:object) => TuyaLink} [deps.linkFactory] for tests
   * @param {() => number} [deps.now] for tests
   */
  constructor({ api, log, device, cached, linkFactory, now }) {
    this.api = api;
    this.matter = api.matter;
    this.log = log;
    this.cfg = device;
    this.name = device.name;
    this.now = now ?? Date.now;
    this.uuid = this.matter.uuid.generate(`${PLUGIN_NAME}:${device.id}`);

    const context = cached?.context ?? {};
    this.context = { deviceId: device.id, ...context };
    this.meter = new EnergyMeter(context.energy, { maxGapMs: Math.max(120_000, device.pollInterval * 3000) });
    this.scale = new PowerScale(device.powerScale, context.powerScale);

    this.on = typeof cached?.clusters?.onOff?.onOff === 'boolean' ? cached.clusters.onOff.onOff : null;
    this.power = null; // last { voltage, activeCurrent, activePower } in mV, mA, mW
    this.lastPowerPush = 0;
    this.powerTimer = null;
    this.lastFault = null;
    this.lastTemperature = null;
    this.lastLeakage = null;
    this.pushedPower = null; // the last power reading sent, to skip identical ones
    this.energySeen = false;
    this.stopping = false;
    this.timers = [];

    const makeLink = linkFactory ?? ((opts) => new TuyaLink(opts));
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
  accessory() {
    const T = this.matter.deviceTypes;
    const accessory = {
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
        electricalPowerMeasurement: { voltage: null, activeCurrent: null, activePower: null },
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
    if (this.cfg.exposeTemperature) {
      accessory.parts = [{
        id: TEMPERATURE_PART,
        displayName: `${this.name} Temperature`,
        deviceType: T.TemperatureSensor,
        clusters: { temperatureMeasurement: { measuredValue: null, minMeasuredValue: -4000, maxMeasuredValue: 12500 } },
      }];
    }
    return accessory;
  }

  /** Call once the accessory is registered. */
  start() {
    this.link.on('dps', (dps) => this.#onDps(dps));
    this.link.on('disconnected', () => this.#onOffline());
    this.#every(ENERGY_PUSH_MS, () => this.#pushEnergy());
    this.#every(PERSIST_MS, () => this.persist());
    // A restored accessory still holds the last run's readings: they are not current any more.
    this.#update('electricalPowerMeasurement', { voltage: null, activeCurrent: null, activePower: null });
    this.link.start();
  }

  stop() {
    this.stopping = true;
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers = [];
    clearTimeout(this.powerTimer);
    this.link.stop();
  }

  /** Saves the energy counters with the accessory, so the total survives restarts. */
  persist() {
    this.context.energy = this.meter.snapshot();
    if (this.scale.fixed === null && this.scale.settled) {
      this.context.powerScale = this.scale.wattsPerUnit;
    }
    return this.matter
      .updatePlatformAccessories([{ UUID: this.uuid, context: this.context }])
      .catch((error) => this.log.debug(`[${this.name}] could not save state: ${error?.message ?? error}`));
  }

  async #switch(value) {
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
      this.log.error(`[${this.name}] switching ${value ? 'on' : 'off'} failed: ${error?.message ?? error}`);
      throw new S.Failure('The breaker did not take the command');
    }
    this.on = value;
    this.log.info(`[${this.name}] switched ${value ? 'on' : 'off'}`);
  }

  #onDps(dps) {
    const dp = this.cfg.dps;
    const has = (id) => id !== undefined && id !== null && Object.hasOwn(dps, String(id));

    if (has(dp.switch) && typeof dps[dp.switch] === 'boolean' && dps[dp.switch] !== this.on) {
      this.on = dps[dp.switch];
      this.log.info(`[${this.name}] is ${this.on ? 'on' : 'off'}`);
      this.#update('onOff', { onOff: this.on });
    }

    if (has(dp.phase)) {
      const phase = decodePhase(dps[dp.phase]);
      if (phase) {
        this.#onPhase(phase);
      } else {
        this.log.debug(`[${this.name}] unreadable phase value: ${JSON.stringify(dps[dp.phase])}`);
      }
    }

    if (has(dp.energy) && typeof dps[dp.energy] === 'number') {
      const resetsBefore = this.meter.resets;
      this.meter.observeDeviceTotal(Math.round(dps[dp.energy] * this.cfg.energyScale * 1_000_000), this.now());
      if (this.meter.resets !== resetsBefore) {
        this.log.info(`[${this.name}] the breaker's energy counter was cleared; the earlier total is kept`);
        this.persist();
        if (this.link.connected) {
          this.#update('electricalEnergyMeasurement', { cumulativeEnergyImported: { energy: this.meter.cumulative() } });
        }
      }
      if (!this.energySeen) {
        this.energySeen = true;
        this.#pushEnergy();
      }
    }

    if (this.cfg.exposeTemperature && has(dp.temperature) && typeof dps[dp.temperature] === 'number') {
      const measuredValue = Math.round(dps[dp.temperature] * 100);
      if (measuredValue !== this.lastTemperature) {
        this.lastTemperature = measuredValue;
        this.#update('temperatureMeasurement', { measuredValue }, TEMPERATURE_PART);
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

    if (has(dp.leakage) && typeof dps[dp.leakage] === 'number' && dps[dp.leakage] !== this.lastLeakage) {
      this.lastLeakage = dps[dp.leakage];
      this.log.debug(`[${this.name}] leakage current ${this.lastLeakage} mA`);
    }
  }

  #onPhase(phase) {
    const { watts, changed } = this.scale.convert(phase);
    if (changed) {
      this.log.warn(`[${this.name}] power scale corrected to ${this.scale.wattsPerUnit} W per unit from voltage × current; set "powerScale" to fix it`);
      this.persist();
    }
    this.meter.observePower(watts, this.now());
    this.power = {
      voltage: Math.round(phase.voltage * 1000),
      activeCurrent: Math.round(phase.current * 1000),
      activePower: Math.round(watts * 1000),
    };
    this.#schedulePowerPush();
  }

  #schedulePowerPush() {
    if (this.powerTimer) {
      return;
    }
    const wait = Math.max(0, this.lastPowerPush + POWER_PUSH_MS - this.now());
    this.powerTimer = setTimeout(() => {
      this.powerTimer = null;
      const same = this.pushedPower && this.power
        && this.pushedPower.voltage === this.power.voltage
        && this.pushedPower.activeCurrent === this.power.activeCurrent
        && this.pushedPower.activePower === this.power.activePower;
      if (this.power && !same) {
        this.lastPowerPush = this.now();
        this.pushedPower = this.power;
        this.#update('electricalPowerMeasurement', this.power);
      }
    }, wait);
    this.powerTimer.unref?.();
  }

  #pushEnergy() {
    if (!this.link.connected) {
      return;
    }
    const attributes = {};
    const cumulative = this.meter.cumulative();
    if (cumulative !== null) {
      attributes.cumulativeEnergyImported = { energy: cumulative };
    }
    const period = this.meter.takePeriod(this.now());
    if (period) {
      attributes.periodicEnergyImported = period;
    }
    if (Object.keys(attributes).length) {
      this.#update('electricalEnergyMeasurement', attributes);
    }
  }

  #onOffline() {
    this.meter.markGap();
    clearTimeout(this.powerTimer);
    this.powerTimer = null;
    this.power = null;
    this.pushedPower = null;
    if (this.stopping) {
      return; // shutting down: the platform saves once
    }
    // null is Matter's "no measurement available".
    this.#update('electricalPowerMeasurement', { voltage: null, activeCurrent: null, activePower: null });
    this.persist();
  }

  #update(cluster, attributes, partId) {
    return Promise.resolve(this.matter.updateAccessoryState(this.uuid, cluster, attributes, partId))
      .catch((error) => this.log.debug(`[${this.name}] ${cluster} update failed: ${error?.message ?? error}`));
  }

  #every(ms, fn) {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    this.timers.push(timer);
  }
}
