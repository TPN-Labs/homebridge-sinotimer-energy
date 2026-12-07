import { DEFAULT_DPS, DEVICE_DEFAULTS, PROTOCOL_VERSIONS } from './settings.js';

const str = (v) => (typeof v === 'string' ? v.trim() : v === undefined || v === null ? '' : String(v).trim());

/**
 * Checks one entry of `devices` and fills in the defaults.
 * @returns {{device: object|null, errors: string[]}}
 */
export function normalizeDevice(raw, index) {
  const errors = [];
  const where = `devices[${index}]`;
  if (!raw || typeof raw !== 'object') {
    return { device: null, errors: [`${where} is not an object`] };
  }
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
  const protocolVersion = str(raw.protocolVersion) || DEVICE_DEFAULTS.protocolVersion;
  if (!PROTOCOL_VERSIONS.includes(protocolVersion)) {
    errors.push(`${where}: "protocolVersion" must be one of ${PROTOCOL_VERSIONS.join(', ')}`);
  }

  const number = (value, fallback, min, max) => {
    const n = Number(value);
    return value === undefined || value === null || value === '' || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
  };
  let powerScale = raw.powerScale ?? DEVICE_DEFAULTS.powerScale;
  if (powerScale !== 'auto') {
    powerScale = Number(powerScale);
    if (!(powerScale > 0)) {
      errors.push(`${where}: "powerScale" must be "auto" or a positive number of watts per unit`);
    }
  }

  const dps = { ...DEFAULT_DPS };
  for (const [name, value] of Object.entries(raw.dps ?? {})) {
    if (name in dps && value !== undefined && value !== null && value !== '') {
      const n = Number(value);
      if (Number.isInteger(n) && n > 0) {
        dps[name] = n;
      } else {
        errors.push(`${where}: dps.${name} must be a positive integer`);
      }
    }
  }

  const device = {
    name,
    id,
    key,
    ip,
    protocolVersion,
    port: number(raw.port, DEVICE_DEFAULTS.port, 1, 65535),
    pollInterval: number(raw.pollInterval, DEVICE_DEFAULTS.pollInterval, 2, 300),
    energyScale: number(raw.energyScale, DEVICE_DEFAULTS.energyScale, 0.000001, 1000),
    powerScale,
    allowTurnOff: typeof raw.allowTurnOff === 'boolean' ? raw.allowTurnOff : DEVICE_DEFAULTS.allowTurnOff,
    exposeTemperature: raw.exposeTemperature === true,
    manufacturer: str(raw.manufacturer) || DEVICE_DEFAULTS.manufacturer,
    model: str(raw.model) || DEVICE_DEFAULTS.model,
    dps,
  };
  return { device: errors.length ? null : device, errors };
}
