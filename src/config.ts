import {
  DEFAULT_DPS,
  DEVICE_DEFAULTS,
  type DpMap,
  type DpName,
  PROTOCOL_VERSIONS,
  type ProtocolVersion,
} from './settings.js';

/** One breaker's settings, checked and with the defaults filled in. */
export interface DeviceConfig {
  name: string;
  id: string;
  key: string;
  ip: string;
  protocolVersion: ProtocolVersion;
  port: number;
  /** Seconds between full status reads. */
  pollInterval: number;
  /** kWh per unit of the energy datapoint. */
  energyScale: number;
  /** Watts per unit of the power field in phase_a, or 'auto' to detect it. */
  powerScale: 'auto' | number;
  allowTurnOff: boolean;
  exposeTemperature: boolean;
  /** Voltage, current and power as extra sensors, since Apple Home shows only watts. */
  exposeReadings: boolean;
  manufacturer: string;
  model: string;
  dps: DpMap;
}

export interface NormalizeResult {
  device: DeviceConfig | null;
  /** The configured device id, also when the entry has errors ('' if there is none). */
  id: string;
  errors: string[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim());

const isProtocolVersion = (v: string): v is ProtocolVersion => (PROTOCOL_VERSIONS as readonly string[]).includes(v);

/**
 * Checks one entry of `devices` and fills in the defaults.
 */
export function normalizeDevice(input: unknown, index: number): NormalizeResult {
  const errors: string[] = [];
  const where = `devices[${index}]`;
  if (!input || typeof input !== 'object') {
    return { device: null, id: '', errors: [`${where} is not an object`] };
  }
  const raw = input as Record<string, unknown>;
  const id = str(raw.id);
  const key = str(raw.key);
  const ip = str(raw.ip);
  const name = str(raw.name) || `Breaker ${id.slice(-4) || index + 1}`;
  if (!id) {
    errors.push(`${where}: "id" (Tuya device id) is required`);
  }
  if (key.length !== 16) {
    errors.push(`${where}: "key" (local key) must be 16 characters, got ${key.length}`);
  }
  if (!ip) {
    errors.push(`${where}: "ip" is required (protocol 3.5 devices do not announce themselves reliably)`);
  }
  const version = str(raw.protocolVersion) || DEVICE_DEFAULTS.protocolVersion;
  if (!isProtocolVersion(version)) {
    errors.push(`${where}: "protocolVersion" must be one of ${PROTOCOL_VERSIONS.join(', ')}`);
  }

  const number = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(value);
    return value === undefined || value === null || value === '' || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
  };
  let powerScale: 'auto' | number = DEVICE_DEFAULTS.powerScale;
  const rawScale = raw.powerScale ?? DEVICE_DEFAULTS.powerScale;
  if (rawScale !== 'auto') {
    powerScale = Number(rawScale);
    if (!(powerScale > 0)) {
      errors.push(`${where}: "powerScale" must be "auto" or a positive number of watts per unit`);
    }
  }

  const dps: DpMap = { ...DEFAULT_DPS };
  const rawDps = raw.dps && typeof raw.dps === 'object' ? (raw.dps as Record<string, unknown>) : {};
  for (const [dpName, value] of Object.entries(rawDps)) {
    if (dpName in dps && value !== undefined && value !== null && value !== '') {
      const n = Number(value);
      if (Number.isInteger(n) && n > 0) {
        dps[dpName as DpName] = n;
      } else {
        errors.push(`${where}: dps.${dpName} must be a positive integer`);
      }
    }
  }

  if (errors.length || !isProtocolVersion(version)) {
    return { device: null, id, errors };
  }
  const device: DeviceConfig = {
    name,
    id,
    key,
    ip,
    protocolVersion: version,
    port: number(raw.port, DEVICE_DEFAULTS.port, 1, 65535),
    pollInterval: number(raw.pollInterval, DEVICE_DEFAULTS.pollInterval, 2, 300),
    energyScale: number(raw.energyScale, DEVICE_DEFAULTS.energyScale, 0.000001, 1000),
    powerScale,
    allowTurnOff: typeof raw.allowTurnOff === 'boolean' ? raw.allowTurnOff : DEVICE_DEFAULTS.allowTurnOff,
    exposeTemperature: raw.exposeTemperature === true,
    exposeReadings: raw.exposeReadings === true,
    manufacturer: str(raw.manufacturer) || DEVICE_DEFAULTS.manufacturer,
    model: str(raw.model) || DEVICE_DEFAULTS.model,
    dps,
  };
  return { device, id, errors };
}
