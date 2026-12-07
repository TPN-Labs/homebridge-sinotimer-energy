import { Breaker } from './breaker.js';
import { normalizeDevice } from './config.js';
import { MIN_HOMEBRIDGE, PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/**
 * Matter-only platform: each configured breaker becomes a Matter On/Off Plug-in Unit with
 * electrical power and energy measurement, which Apple Home shows in its Energy view.
 */
export class SinotimerEnergyPlatform {
  /**
   * @param {import('homebridge').Logging} log
   * @param {import('homebridge').PlatformConfig} config
   * @param {import('homebridge').API} api
   * @param {object} [testing] linkFactory / now overrides
   */
  constructor(log, config, api, testing = {}) {
    this.log = log;
    this.config = config ?? {};
    this.api = api;
    this.testing = testing;
    /** @type {Map<string, object>} Matter accessories restored from the cache */
    this.cached = new Map();
    /** @type {Breaker[]} */
    this.breakers = [];

    api.on('didFinishLaunching', () => {
      this.launch().catch((error) => this.log.error(`Start failed: ${error?.stack ?? error}`));
    });
    api.on('shutdown', () => {
      for (const breaker of this.breakers) {
        breaker.persist();
        breaker.stop();
      }
    });
  }

  /** Homebridge hands back each cached Matter accessory before didFinishLaunching. */
  configureMatterAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  async launch() {
    const api = this.api;
    if (typeof api.versionGreaterOrEqual === 'function' && !api.versionGreaterOrEqual(MIN_HOMEBRIDGE)) {
      this.log.error(`Homebridge ${MIN_HOMEBRIDGE} or newer is needed (this is ${api.serverVersion}).`);
      return;
    }
    if (!api.matter || (typeof api.isMatterEnabled === 'function' && !api.isMatterEnabled())) {
      this.log.error(
        'Matter is not enabled on the bridge this plugin runs on. Run it as a child bridge with Matter on '
        + '(Homebridge UI > Plugins > this plugin > Child Bridge Config, or a "matter" block in "_bridge"). '
        + 'Apple Home only shows energy for Matter accessories.',
      );
      return;
    }

    const devices = [];
    const seen = new Set();
    (Array.isArray(this.config.devices) ? this.config.devices : []).forEach((raw, index) => {
      const { device, errors } = normalizeDevice(raw, index);
      for (const error of errors) {
        this.log.error(error);
      }
      if (!device) {
        return;
      }
      if (seen.has(device.id)) {
        this.log.error(`Device ${device.id} is configured twice; the second entry is skipped.`);
        return;
      }
      seen.add(device.id);
      devices.push(device);
    });
    if (devices.length === 0) {
      this.log.warn('No valid devices configured.');
    }

    this.breakers = devices.map((device) => {
      const uuid = api.matter.uuid.generate(`${PLUGIN_NAME}:${device.id}`);
      return new Breaker({ api, log: this.log, device, cached: this.cached.get(uuid), ...this.testing });
    });

    const keep = new Set(this.breakers.map((b) => b.uuid));
    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length) {
      this.log.info(`Removing ${stale.length} accessory(ies) no longer in the config.`);
      await api.matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale.map((a) => ({ UUID: a.UUID })));
    }

    if (this.breakers.length === 0) {
      return;
    }
    // Every accessory is registered on every start: handlers can not be cached.
    await api.matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.breakers.map((b) => b.accessory()));
    for (const breaker of this.breakers) {
      breaker.start();
    }
  }
}
