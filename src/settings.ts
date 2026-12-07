/** npm package name; must match package.json. */
export const PLUGIN_NAME = 'homebridge-sinotimer-energy';

/** Platform alias used in config.json and config.schema.json. */
export const PLATFORM_NAME = 'SinotimerEnergy';

/**
 * Oldest Homebridge this plugin works with. 2.5.1 is the first release that treats a platform with
 * only `configureMatterAccessory` as dynamic (older ones remove its cached accessories as orphans
 * at every start) and whose `updatePlatformAccessories` takes only the fields given (older ones
 * replace the whole accessory with the UUID-and-context object `persist()` sends).
 */
export const MIN_HOMEBRIDGE = '2.5.1';

/** The datapoints the plugin reads or writes. */
export type DpName = 'energy' | 'phase' | 'fault' | 'leakage' | 'switch' | 'temperature';

/** Datapoint number for each datapoint the plugin uses. */
export type DpMap = Record<DpName, number>;

/**
 * Tuya datapoints of the SINOTIMER SVP-688W (Tuya category `dlq`, product id ykbbn1x28mqhkxmi).
 * Other `dlq` breakers mostly share them; each can be overridden per device in the config.
 */
export const DEFAULT_DPS: Readonly<DpMap> = Object.freeze({
  energy: 1, // total_forward_energy, integer, 0.01 kWh
  phase: 6, // phase_a, raw 8 bytes: voltage / current / power
  fault: 9, // fault, bitmap
  leakage: 15, // leakage_current, mA
  switch: 16, // switch, bool
  temperature: 47, // temp_value, °C
});

export const PROTOCOL_VERSIONS = ['3.1', '3.3', '3.4', '3.5'] as const;

export type ProtocolVersion = (typeof PROTOCOL_VERSIONS)[number];

/** Defaults for the per-device options. */
export const DEVICE_DEFAULTS = Object.freeze({
  protocolVersion: '3.5' as ProtocolVersion,
  port: 6668,
  pollInterval: 10, // seconds between full status reads
  energyScale: 0.01, // kWh per unit of the energy datapoint
  powerScale: 'auto' as const, // watts per unit of the power field in phase_a: 'auto', 0.1 or 1
  allowTurnOff: true,
  exposeTemperature: false,
  exposeReadings: false,
  manufacturer: 'SINOTIMER',
  model: 'SVP-688W',
});
