/**
 * Decoding of the breaker's raw datapoints.
 *
 * phase_a (DP 6) is 8 bytes, big-endian, sent by Tuya as base64:
 *   bytes 0-1  voltage, 0.1 V
 *   bytes 2-4  current, 0.001 A
 *   bytes 5-7  active power, unit depends on the firmware (0.1 W on the SVP-688W data model,
 *              1 W on several other dlq breakers), see PowerScale below.
 */

/** One phase reading: volts, amps and raw power units. */
export interface PhaseReading {
  voltage: number;
  current: number;
  powerRaw: number;
}

/**
 * @param value raw phase datapoint (base64, hex or a Buffer)
 */
export function decodePhase(value: unknown): PhaseReading | null {
  let buf: Buffer;
  if (Buffer.isBuffer(value)) {
    buf = value;
  } else if (typeof value === 'string' && value.length > 0) {
    buf = /^[0-9a-f]{16}$/i.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  } else {
    return null;
  }
  if (buf.length < 8) {
    return null;
  }
  return {
    voltage: buf.readUInt16BE(0) / 10,
    current: buf.readUIntBE(2, 3) / 1000,
    powerRaw: buf.readUIntBE(5, 3),
  };
}

/** Power factor range a real load can show; outside it, a scale is taken as wrong. */
const PF_MIN = 0.2;
const PF_MAX = 1.1;
/** Below this apparent power (VA) the reading says too little to judge the scale. */
const MIN_APPARENT_VA = 50;
const CANDIDATES: readonly number[] = [0.1, 1];
const WINDOW = 5;
const NEEDED = 4;

const isCandidate = (v: unknown): v is number => typeof v === 'number' && CANDIDATES.includes(v);

/**
 * Works out how many watts one unit of the power field is worth.
 *
 * The SVP-688W data model says 0.0001 kW (0.1 W), which is the default. Some firmwares of
 * related breakers send whole watts. With `auto`, each reading under real load is checked
 * against voltage × current: the scale that gives a believable power factor gets a vote, and
 * four agreeing votes out of the last five settle it. A fixed setting is never changed.
 */
export class PowerScale {
  readonly fixed: number | null;
  wattsPerUnit: number;
  settled: boolean;
  private readonly votes: number[] = [];

  /**
   * @param setting 'auto', or a fixed number of watts per unit
   * @param learned scale settled on in an earlier run
   */
  constructor(setting: 'auto' | number | string = 'auto', learned?: unknown) {
    const fixed = setting === 'auto' ? null : Number(setting);
    this.fixed = fixed !== null && Number.isFinite(fixed) && fixed > 0 ? fixed : null;
    this.wattsPerUnit = this.fixed ?? (isCandidate(learned) ? learned : CANDIDATES[0]!);
    this.settled = this.fixed !== null || isCandidate(learned);
  }

  /**
   * Converts a reading to watts, learning the scale on the way.
   * @returns changed: the scale was corrected by this reading
   */
  convert(phase: PhaseReading): { watts: number; changed: boolean } {
    const changed = this.settled ? false : this.observe(phase);
    return { watts: phase.powerRaw * this.wattsPerUnit, changed };
  }

  /** @returns whether the scale changed */
  observe({ voltage, current, powerRaw }: PhaseReading): boolean {
    const apparent = voltage * current;
    if (!(apparent >= MIN_APPARENT_VA) || !(powerRaw > 0)) {
      return false;
    }
    const plausible = CANDIDATES.filter((unit) => {
      const pf = (powerRaw * unit) / apparent;
      return pf >= PF_MIN && pf <= PF_MAX;
    });
    if (plausible.length !== 1) {
      return false;
    }
    this.votes.push(plausible[0]!);
    if (this.votes.length > WINDOW) {
      this.votes.shift();
    }
    const winner = CANDIDATES.find((unit) => this.votes.filter((v) => v === unit).length >= NEEDED);
    if (winner === undefined) {
      return false;
    }
    this.settled = true;
    if (winner === this.wattsPerUnit) {
      return false;
    }
    this.wattsPerUnit = winner;
    return true;
  }
}

/**
 * The fault datapoint arrives as a number (bitmap) or, on some firmwares, as base64 bytes.
 */
export function decodeFault(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.length > 0) {
    const buf = Buffer.from(value, 'base64');
    let n = 0;
    for (const byte of buf.subarray(0, 6)) {
      n = n * 256 + byte;
    }
    return n;
  }
  return null;
}
