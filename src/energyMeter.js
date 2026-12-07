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

const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

export class EnergyMeter {
  /**
   * @param {object} [saved] snapshot() of an earlier run
   * @param {object} [options]
   * @param {number} [options.maxGapMs] longest gap between two power readings that is integrated
   */
  constructor(saved = {}, { maxGapMs = 120_000 } = {}) {
    this.offset = num(saved?.offset, 0);
    this.lastDevice = num(saved?.lastDevice, null);
    this.integrated = num(saved?.integrated, 0);
    this.reported = num(saved?.reported, null);
    this.maxGapMs = maxGapMs;
    this.periodMWh = 0;
    this.periodStart = null;
    this.lastSample = null;
    this.resets = 0;
    this.pendingReset = null;
  }

  /**
   * @param {number} mWh the breaker's counter, converted to mWh
   * @param {number} [at] epoch ms of the reading
   *
   * A counter that goes back is taken as cleared only when it stays back for at least
   * RESET_CONFIRMATIONS readings over RESET_CONFIRM_MS: some meters report 0 for a moment after a
   * power cut, and one status read can arrive as several events.
   */
  observeDeviceTotal(mWh, at = Date.now()) {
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
   * @param {number} watts active power
   * @param {number} at epoch ms of the reading
   */
  observePower(watts, at) {
    if (!(typeof watts === 'number' && watts >= 0)) {
      this.lastSample = null;
      return;
    }
    if (this.periodStart === null) {
      this.periodStart = at;
    }
    if (this.#bridgeable(at)) {
      this.#add(((this.lastSample.watts + watts) / 2) * ((at - this.lastSample.at) / HOUR_MS) * 1000);
    }
    this.lastSample = { watts, at };
  }

  /** The device went away: the time until its next reading is not integrated. */
  markGap() {
    this.lastSample = null;
  }

  /** @returns {number|null} lifetime total in mWh, never lower than a value reported before */
  cumulative() {
    let base = null;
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
   * @returns {{energy:number,startTimestamp:number,endTimestamp:number}|null}
   */
  takePeriod(at) {
    if (this.periodStart === null) {
      return null;
    }
    if (this.#bridgeable(at)) {
      // Hold the last reading up to the end of the period.
      this.#add(this.lastSample.watts * ((at - this.lastSample.at) / HOUR_MS) * 1000);
      this.lastSample = { watts: this.lastSample.watts, at };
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

  snapshot() {
    return {
      offset: this.offset,
      lastDevice: this.lastDevice,
      integrated: Math.round(this.integrated),
      reported: this.reported,
    };
  }

  #bridgeable(at) {
    return this.lastSample !== null && at > this.lastSample.at && at - this.lastSample.at <= this.maxGapMs;
  }

  #add(mWh) {
    this.periodMWh += mWh;
    this.integrated += mWh;
  }
}
