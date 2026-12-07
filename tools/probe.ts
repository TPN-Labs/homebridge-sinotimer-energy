#!/usr/bin/env node
// Checks a breaker before it goes into Homebridge: connects with the given id/key/ip/version,
// prints the decoded readings for a while, and says which power scale fits.
//
//   node dist/tools/probe.js --id bf... --key xxxxxxxxxxxxxxxx --ip 192.168.1.50 [--version 3.5] [--seconds 30]
//
// Close the Smart Life / Tuya app first: the breaker allows few local connections.
import { parseArgs } from 'node:util';

import TuyAPI from 'tuyapi';

import { decodeFault, decodePhase, PowerScale } from '../src/decode.js';
import { DEFAULT_DPS } from '../src/settings.js';
import { type Dps, errorText } from '../src/tuyaLink.js';

const { values } = parseArgs({
  options: {
    id: { type: 'string' },
    key: { type: 'string' },
    ip: { type: 'string' },
    version: { type: 'string', default: '3.5' },
    port: { type: 'string', default: '6668' },
    seconds: { type: 'string', default: '30' },
  },
});
if (!values.id || !values.key || !values.ip) {
  console.error('Usage: node dist/tools/probe.js --id <device id> --key <local key> --ip <address> [--version 3.5] [--seconds 30]');
  process.exit(2);
}

const scale = new PowerScale('auto');
const device = new TuyAPI({ id: values.id, key: values.key, ip: values.ip, port: Number(values.port), version: values.version });
device.on('error', (e: unknown) => console.error('error:', errorText(e)));

const show = (payload: unknown): void => {
  const p = payload as { dps?: Dps; data?: { dps?: Dps } } | null | undefined;
  const dps = p?.dps ?? p?.data?.dps;
  if (!dps) {
    return;
  }
  const parts: string[] = [];
  if (DEFAULT_DPS.switch in dps) parts.push(`switch=${dps[DEFAULT_DPS.switch] ? 'on' : 'off'}`);
  if (DEFAULT_DPS.phase in dps) {
    const reading = decodePhase(dps[DEFAULT_DPS.phase]);
    if (reading) {
      scale.observe(reading);
      parts.push(
        `${reading.voltage.toFixed(1)} V`,
        `${reading.current.toFixed(3)} A`,
        `power raw ${reading.powerRaw} (= ${(reading.powerRaw * 0.1).toFixed(1)} W at 0.1 W/unit, ${reading.powerRaw} W at 1 W/unit)`,
      );
    }
  }
  if (DEFAULT_DPS.energy in dps) parts.push(`total ${(Number(dps[DEFAULT_DPS.energy]) * 0.01).toFixed(2)} kWh`);
  if (DEFAULT_DPS.temperature in dps) parts.push(`${String(dps[DEFAULT_DPS.temperature])} °C`);
  if (DEFAULT_DPS.leakage in dps) parts.push(`leakage ${String(dps[DEFAULT_DPS.leakage])} mA`);
  if (DEFAULT_DPS.fault in dps) parts.push(`fault 0x${(decodeFault(dps[DEFAULT_DPS.fault]) ?? 0).toString(16)}`);
  console.log(new Date().toLocaleTimeString(), parts.join(' | '), '\n   raw:', JSON.stringify(dps));
};
device.on('data', show);
device.on('dp-refresh', show);

try {
  await device.connect();
  console.log(`Connected (protocol ${values.version}). Reading for ${values.seconds} s; put some load on the circuit to check the power scale.`);
} catch (error) {
  console.error(`Could not connect: ${errorText(error)}. Check the IP, the local key and the protocol version (try 3.4 or 3.3).`);
  process.exit(1);
}
const timer = setInterval(() => device.get({ schema: true }).then(show).catch(() => {}), 5000);
setTimeout(() => {
  clearInterval(timer);
  device.disconnect();
  console.log(scale.settled
    ? `\nPower scale: ${scale.wattsPerUnit} W per unit.`
    : '\nPower scale: not enough load seen to tell (need over ~50 VA). The plugin will work it out by itself, or set powerScale.');
  process.exit(0);
}, Number(values.seconds) * 1000);
