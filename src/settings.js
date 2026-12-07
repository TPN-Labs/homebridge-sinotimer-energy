/** npm package name; must match package.json. */
export const PLUGIN_NAME = 'homebridge-sinotimer-energy';

/** Platform alias used in config.json and config.schema.json. */
export const PLATFORM_NAME = 'SinotimerEnergy';

/** Homebridge release whose Matter API carries the electrical measurement clusters and status errors. */
export const MIN_HOMEBRIDGE = '2.3.0';

/**
 * Tuya datapoints of the SINOTIMER SVP-688W (Tuya category `dlq`, product id ykbbn1x28mqhkxmi).
 * Other `dlq` breakers mostly share them; each can be overridden per device in the config.
 */
export const DEFAULT_DPS = Object.freeze({
  energy: 1, // total_forward_energy, integer, 0.01 kWh
  phase: 6, // phase_a, raw 8 bytes: voltage / current / power
  fault: 9, // fault, bitmap
  leakage: 15, // leakage_current, mA
  switch: 16, // switch, bool
  temperature: 47, // temp_value, °C
});

/** Defaults for the per-device options. */
export const DEVICE_DEFAULTS = Object.freeze({
  protocolVersion: '3.5',
  port: 6668,
  pollInterval: 10, // seconds between full status reads
  energyScale: 0.01, // kWh per unit of the energy datapoint
  powerScale: 'auto', // watts per unit of the power field in phase_a: 'auto', 0.1 or 1
  allowTurnOff: true,
  exposeTemperature: false,
  manufacturer: 'SINOTIMER',
  model: 'SVP-688W',
});

export const PROTOCOL_VERSIONS = ['3.1', '3.3', '3.4', '3.5'];
