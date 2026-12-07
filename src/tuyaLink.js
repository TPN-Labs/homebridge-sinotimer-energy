import { EventEmitter } from 'node:events';

import TuyAPI from 'tuyapi';

const BACKOFF_S = [5, 10, 20, 40, 60];

/**
 * One local connection to a Tuya device, kept open and re-opened when it drops.
 *
 * Events:
 * - `dps` (object): datapoints the device reported (pushed, or answered to a status read)
 * - `connected`
 * - `disconnected`
 */
export class TuyaLink extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.id
   * @param {string} options.key
   * @param {string} options.ip
   * @param {number} options.port
   * @param {string} options.version
   * @param {number} options.pollInterval seconds between full status reads
   * @param {import('homebridge').Logging} options.log
   * @param {string} options.name for log lines
   * @param {(opts:object) => any} [options.factory] makes the tuyapi device (tests)
   */
  constructor({ id, key, ip, port, version, pollInterval, log, name, factory }) {
    super();
    this.options = { id, key, ip, port, version };
    this.pollMs = Math.max(2, pollInterval) * 1000;
    this.log = log;
    this.name = name;
    this.factory = factory ?? ((opts) => new TuyAPI(opts));
    this.device = null;
    this.connected = false;
    this.connecting = false;
    this.stopped = true;
    this.failures = 0;
    this.reconnectTimer = null;
    this.pollTimer = null;
  }

  start() {
    this.stopped = false;
    this.#connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.#stopPolling();
    this.#teardown();
    if (this.connected) {
      this.connected = false;
      this.emit('disconnected');
    }
  }

  /**
   * @param {number} dp
   * @param {unknown} value
   */
  async set(dp, value) {
    if (!this.connected || !this.device) {
      throw new Error('not connected');
    }
    await this.device.set({ dps: dp, set: value });
  }

  /** Asks for every datapoint now. */
  async poll() {
    if (!this.connected || !this.device) {
      return;
    }
    try {
      const payload = await this.device.get({ schema: true });
      this.#payload(payload);
    } catch (error) {
      this.log.debug(`[${this.name}] status read failed: ${error?.message ?? error}`);
    }
  }

  async #connect() {
    if (this.stopped || this.connecting || this.connected) {
      return;
    }
    this.connecting = true;
    this.#teardown();
    let device;
    try {
      device = this.factory({
        ...this.options,
        issueGetOnConnect: true,
        issueRefreshOnConnect: false,
      });
    } catch (error) {
      // Bad id/key: tuyapi throws in its constructor. Nothing to retry.
      this.connecting = false;
      this.log.error(`[${this.name}] ${error?.message ?? error}`);
      return;
    }
    this.device = device;
    device.on('connected', () => {
      if (device !== this.device) {
        return;
      }
      this.connected = true;
      this.failures = 0;
      this.log.info(`[${this.name}] connected to ${this.options.ip} (protocol ${this.options.version})`);
      this.emit('connected');
      this.#startPolling();
    });
    device.on('disconnected', () => {
      if (device === this.device) {
        this.#lost('connection closed');
      }
    });
    device.on('error', (error) => {
      // tuyapi reports socket and protocol problems here; a lost socket also emits 'disconnected'.
      this.log.debug(`[${this.name}] ${typeof error === 'string' ? error : error?.message ?? error}`);
    });
    device.on('data', (payload) => this.#payload(payload));
    device.on('dp-refresh', (payload) => this.#payload(payload));
    // A socket that opens but never finishes the handshake (wrong protocol version) would
    // otherwise leave the link waiting for ever.
    const watchdog = setTimeout(() => {
      if (device === this.device && !this.connected) {
        this.connecting = false;
        this.#lost('no handshake within 20 s, check the protocol version and local key');
      }
    }, 20_000);
    watchdog.unref?.();
    try {
      await device.connect();
    } catch (error) {
      if (device === this.device && !this.connected) {
        this.connecting = false;
        this.#lost(error?.message ?? String(error));
      }
    } finally {
      clearTimeout(watchdog);
      if (device === this.device) {
        this.connecting = false;
      }
    }
  }

  #payload(payload) {
    // 3.1-3.3 put the datapoints in `dps`; 3.4/3.5 status pushes nest them in `data.dps`.
    const dps = payload?.dps ?? payload?.data?.dps;
    if (dps && typeof dps === 'object' && Object.keys(dps).length > 0) {
      this.emit('dps', dps);
    }
  }

  #lost(reason) {
    this.#stopPolling();
    const was = this.connected;
    this.connected = false;
    this.#teardown();
    if (was) {
      this.log.warn(`[${this.name}] disconnected (${reason}), reconnecting`);
      this.emit('disconnected');
    } else {
      const quiet = this.failures > 0 && this.failures % 10 !== 0;
      this.log[quiet ? 'debug' : 'warn'](`[${this.name}] cannot connect to ${this.options.ip}: ${reason}`);
    }
    if (this.stopped) {
      return;
    }
    const delay = BACKOFF_S[Math.min(this.failures, BACKOFF_S.length - 1)];
    this.failures += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.#connect(), delay * 1000);
    this.reconnectTimer.unref?.();
  }

  #teardown() {
    const device = this.device;
    this.device = null;
    if (device) {
      device.removeAllListeners();
      device.on('error', () => {}); // a late socket error must not become an uncaught exception
      try {
        device.disconnect();
      } catch {
        // already closed
      }
    }
  }

  #startPolling() {
    this.#stopPolling();
    this.pollTimer = setInterval(() => this.poll(), this.pollMs);
    this.pollTimer.unref?.();
  }

  #stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }
}
