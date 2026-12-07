/**
 * Turns the breaker's readings into the two energy values Matter carries, both in mWh:
 *
 * - cumulative: the lifetime total. Taken from the breaker's own counter (DP 1). It never goes
 *   down: when the counter is cleared in the Tuya app, the old count is carried as an offset.
 *   Without a counter, the plugin's own integration of power is used.
 * - periodic: energy used since the last report, integrated from the power readings. Apple
 *   Home uses it to attribute energy to the device.
 */

const HOUR_MS = 3_600_000;
const RESET_CONFIRMATIONS = 3;
const RESET_CONFIRM_MS = 120_000;
const MATTER_EPOCH_FLOOR_S = 946_684_800; // 2000-01-01, the earliest Matter epoch-s value

/** What is saved with the accessory so the total survives restarts. */
export interface EnergySnapshot {
  offset: number;
  lastDevice: number | null;
  integrated: number;
  reported: number | null;
}

/** One periodic energy report, in mWh and Matter epoch seconds. */
export interface EnergyPeriod {
  energy: number;
  startTimestamp: number;
  endTimestamp: number;
}

interface Sample {
  watts: number;
  /** When the breaker measured this power. */
  measuredAt: number;
  /** How far it has been integrated: the measurement, or the end of the last period it was held into. */
  at: number;
}

function num(v: unknown, fallback: number): number;
function num(v: unknown, fallback: null): number | null;
function num(v: unknown, fallback: number | null): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export class EnergyMeter {
  offset: number;
  lastDevice: number | null;
  integrated: number;
  reported: number | null;
  readonly maxGapMs: number;
  /** How many counter resets were seen in this run. */
  resets = 0;
  private periodMWh = 0;
  private periodStart: number | null = null;
  private lastSample: Sample | null = null;
  private pendingReset: { since: number; count: number } | null = null;

  /**
   * @param saved snapshot() of an earlier run
   * @param options.maxGapMs longest gap between two power readings that is integrated
   */
  constructor(saved?: unknown, { maxGapMs = 120_000 }: { maxGapMs?: number } = {}) {
    const s = saved && typeof saved === 'object' ? (saved as Record<string, unknown>) : {};
    this.offset = num(s.offset, 0);
    this.lastDevice = num(s.lastDevice, null);
    this.integrated = num(s.integrated, 0);
    this.reported = num(s.reported, null);
    this.maxGapMs = maxGapMs;
  }

  /**
   * @param mWh the breaker's counter, converted to mWh
   * @param at epoch ms of the reading
   *
   * A counter that goes back is taken as cleared only when it stays back for at least
   * RESET_CONFIRMATIONS readings over RESET_CONFIRM_MS: some meters report 0 for a moment after a
   * power cut, and one status read can arrive as several events.
   */
  observeDeviceTotal(mWh: number, at: number = Date.now()): void {
    if (!(typeof mWh === 'number' && mWh >= 0)) {
      return;
    }
    if (this.lastDevice === null || mWh >= this.lastDevice) {
      this.pendingReset = null;
      this.lastDevice = mWh;
      return;
    }
    this.pendingReset ??= { since: at, count: 0 };
    this.pendingReset.count += 1;
    if (this.pendingReset.count >= RESET_CONFIRMATIONS && at - this.pendingReset.since >= RESET_CONFIRM_MS) {
      this.offset += this.lastDevice;
      this.lastDevice = mWh;
      this.pendingReset = null;
      this.resets += 1;
    }
  }

  /**
   * @param watts active power
   * @param at epoch ms of the reading
   */
  observePower(watts: number, at: number): void {
    if (!(typeof watts === 'number' && watts >= 0)) {
      this.lastSample = null;
      return;
    }
    if (this.periodStart === null) {
      this.periodStart = at;
    }
    const last = this.lastSample;
    if (last !== null && at > last.at && at - last.measuredAt <= this.maxGapMs) {
      this.#add(((last.watts + watts) / 2) * ((at - last.at) / HOUR_MS) * 1000);
    }
    this.lastSample = { watts, measuredAt: at, at };
  }

  /** The device went away: the time until its next reading is not integrated. */
  markGap(): void {
    this.lastSample = null;
  }

  /** @returns lifetime total in mWh, never lower than a value reported before */
  cumulative(): number | null {
    let base: number | null = null;
    if (this.lastDevice !== null) {
      base = this.offset + this.lastDevice;
    } else if (this.integrated > 0 || this.lastSample !== null) {
      base = this.integrated;
    }
    if (base === null) {
      return this.reported;
    }
    this.reported = Math.round(Math.max(base, this.reported ?? 0));
    return this.reported;
  }

  /**
   * Closes the running period at `at` and opens the next one.
   */
  takePeriod(at: number): EnergyPeriod | null {
    if (this.periodStart === null) {
      return null;
    }
    const last = this.lastSample;
    if (last !== null) {
      // Hold the last reading up to the end of the period, but never more than maxGapMs past
      // the measurement itself: a breaker that went quiet does not keep using power.
      const holdUntil = Math.min(at, last.measuredAt + this.maxGapMs);
      if (holdUntil > last.at) {
        this.#add(last.watts * ((holdUntil - last.at) / HOUR_MS) * 1000);
        this.lastSample = { ...last, at: holdUntil };
      }
    }
    const startTimestamp = Math.max(Math.floor(this.periodStart / 1000), MATTER_EPOCH_FLOOR_S);
    const endTimestamp = Math.floor(at / 1000);
    if (endTimestamp <= startTimestamp) {
      return null;
    }
    const energy = Math.round(this.periodMWh);
    this.periodMWh -= energy; // keep the rounding remainder for the next period
    this.periodStart = at;
    return { energy, startTimestamp, endTimestamp };
  }

  snapshot(): EnergySnapshot {
    return {
      offset: this.offset,
      lastDevice: this.lastDevice,
      integrated: Math.round(this.integrated),
      reported: this.reported,
    };
  }

  #add(mWh: number): void {
    this.periodMWh += mWh;
    this.integrated += mWh;
  }
}
