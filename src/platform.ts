import type { API, Logging, MatterAccessory, PlatformConfig } from 'homebridge';

import { Breaker, type BreakerTesting } from './breaker.js';
import { type DeviceConfig, normalizeDevice } from './config.js';
import { MIN_HOMEBRIDGE, PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { errorText } from './tuyaLink.js';

/**
 * Matter-only platform: each configured breaker becomes a Matter On/Off Plug-in Unit with
 * electrical power and energy measurement, which Apple Home shows in its Energy view.
 */
export class SinotimerEnergyPlatform {
  readonly log: Logging;
  readonly config: PlatformConfig;
  readonly api: API;
  private readonly testing: BreakerTesting;
  /** Matter accessories restored from the cache. */
  readonly cached = new Map<string, MatterAccessory>();
  breakers: Breaker[] = [];

  /**
   * @param testing linkFactory / now overrides
   */
  constructor(log: Logging, config: PlatformConfig | undefined, api: API, testing: BreakerTesting = {}) {
    this.log = log;
    this.config = config ?? ({ platform: PLATFORM_NAME } as PlatformConfig);
    this.api = api;
    this.testing = testing;

    api.on('didFinishLaunching', () => {
      this.launch().catch((error: unknown) => this.log.error(`Start failed: ${error instanceof Error ? error.stack : errorText(error)}`));
    });
    api.on('shutdown', () => {
      for (const breaker of this.breakers) {
        void breaker.persist();
        breaker.stop();
      }
    });
  }

  /** Homebridge hands back each cached Matter accessory before didFinishLaunching. */
  configureMatterAccessory(accessory: MatterAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  async launch(): Promise<void> {
    const api = this.api;
    if (typeof api.versionGreaterOrEqual === 'function' && !api.versionGreaterOrEqual(MIN_HOMEBRIDGE)) {
      this.log.error(`Homebridge ${MIN_HOMEBRIDGE} or newer is needed (this is ${api.serverVersion}).`);
      return;
    }
    const matter = api.matter;
    if (!matter || (typeof api.isMatterEnabled === 'function' && !api.isMatterEnabled())) {
      this.log.error(
        'Matter is not enabled on the bridge this plugin runs on. Run it as a child bridge with Matter on '
        + '(Homebridge UI > Plugins > this plugin > Child Bridge Config, or a "matter" block in "_bridge"). '
        + 'Apple Home only shows energy for Matter accessories.',
      );
      return;
    }

    const devices: DeviceConfig[] = [];
    const seen = new Set<string>();
    /** Every configured id, valid entry or not: their accessories are not removed. */
    const configuredIds = new Set<string>();
    const entries: unknown[] = Array.isArray(this.config.devices) ? this.config.devices : [];
    entries.forEach((raw, index) => {
      const { device, id, errors } = normalizeDevice(raw, index);
      for (const error of errors) {
        this.log.error(error);
      }
      if (id) {
        configuredIds.add(id);
      }
      if (!device) {
        if (id && this.cached.has(matter.uuid.generate(`${PLUGIN_NAME}:${id}`))) {
          // A typo must not unpair the breaker or drop its energy total: keep it, unconnected.
          this.log.warn(`Device ${id} is kept in Apple Home but not connected until its settings are fixed.`);
        }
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
      const uuid = matter.uuid.generate(`${PLUGIN_NAME}:${device.id}`);
      return new Breaker({ api, log: this.log, device, cached: this.cached.get(uuid), ...this.testing });
    });

    const keep = new Set([...configuredIds].map((id) => matter.uuid.generate(`${PLUGIN_NAME}:${id}`)));
    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length) {
      this.log.info(`Removing ${stale.length} accessory(ies) no longer in the config.`);
      // Only the UUID is needed to unregister.
      await matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale.map((a) => ({ UUID: a.UUID }) as MatterAccessory));
    }

    if (this.breakers.length === 0) {
      return;
    }
    // Every accessory is registered on every start: handlers can not be cached.
    await matter.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.breakers.map((b) => b.accessory() as MatterAccessory));
    for (const breaker of this.breakers) {
      breaker.start();
    }
  }
}
