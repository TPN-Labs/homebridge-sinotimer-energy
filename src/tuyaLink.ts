import { EventEmitter } from 'node:events';

import type { Logging } from 'homebridge';
import TuyAPI from 'tuyapi';

const BACKOFF_S = [5, 10, 20, 40, 60];

/** Datapoints as the device reports them, keyed by datapoint number. */
export type Dps = Record<string, unknown>;

/** A value a datapoint can be set to. */
export type DpValue = boolean | number | string;

/** The parts of a tuyapi device the link uses. */
export interface TuyaDevice {
  connect(): Promise<unknown>;
  disconnect(): void;
  get(options: { schema: boolean }): Promise<unknown>;
  set(options: { dps: number; set: DpValue }): Promise<unknown>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeAllListeners(): unknown;
  /** tuyapi's TCP socket. */
  client?: { destroy(): void } | undefined;
  /** tuyapi's pending connect() promise, settled by it on timeout, error or handshake. */
  connectPromise?: { reject?: (error: Error) => void } | undefined;
}

export interface TuyaDeviceOptions {
  id: string;
  key: string;
  ip: string;
  port: number;
  version: string;
  issueGetOnConnect: boolean;
  issueRefreshOnConnect: boolean;
}

export interface LinkOptions {
  id: string;
  key: string;
  ip: string;
  port: number;
  version: string;
  /** Seconds between full status reads. */
  pollInterval: number;
  log: Logging;
  /** For log lines. */
  name: string;
  /** Makes the tuyapi device (tests). */
  factory?: (opts: TuyaDeviceOptions) => TuyaDevice;
  /** How long a connection may take to finish the Tuya handshake (tests). */
  handshakeTimeoutMs?: number;
}

/** What a breaker needs from its device connection. */
export interface Link {
  readonly connected: boolean;
  start(): void;
  stop(): void;
  set(dp: number, value: DpValue): Promise<void>;
  on(event: 'dps', listener: (dps: Dps) => void): unknown;
  on(event: 'connected' | 'disconnected', listener: () => void): unknown;
}

interface LinkEvents {
  dps: [dps: Dps];
  connected: [];
  disconnected: [];
}

/**
 * One local connection to a Tuya device, kept open and re-opened when it drops.
 *
 * Events:
 * - `dps` (object): datapoints the device reported (pushed, or answered to a status read)
 * - `connected`
 * - `disconnected`
 */
export class TuyaLink extends EventEmitter<LinkEvents> implements Link {
  readonly options: Pick<LinkOptions, 'id' | 'key' | 'ip' | 'port' | 'version'>;
  readonly pollMs: number;
  readonly handshakeTimeoutMs: number;
  readonly log: Logging;
  readonly name: string;
  private readonly factory: (opts: TuyaDeviceOptions) => TuyaDevice;
  private device: TuyaDevice | null = null;
  connected = false;
  private connecting = false;
  private stopped = true;
  failures = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;

  constructor({ id, key, ip, port, version, pollInterval, log, name, factory, handshakeTimeoutMs = 20_000 }: LinkOptions) {
    super();
    this.options = { id, key, ip, port, version };
    this.pollMs = Math.max(2, pollInterval) * 1000;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.log = log;
    this.name = name;
    this.factory = factory ?? ((opts) => new TuyAPI(opts) as unknown as TuyaDevice);
  }

  start(): void {
    this.stopped = false;
    void this.#connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.#stopPolling();
    this.#teardown();
    if (this.connected) {
      this.connected = false;
      this.emit('disconnected');
    }
  }

  async set(dp: number, value: DpValue): Promise<void> {
    if (!this.connected || !this.device) {
      throw new Error('not connected');
    }
    await this.device.set({ dps: dp, set: value });
  }

  /**
   * Asks for every datapoint now. The answer arrives through the device's `data` event, which
   * tuyapi emits before get() resolves with the same packet, so the resolved value is not used:
   * forwarding it too would count every reading twice.
   */
  async poll(): Promise<void> {
    if (!this.connected || !this.device) {
      return;
    }
    try {
      await this.device.get({ schema: true });
    } catch (error) {
      this.log.debug(`[${this.name}] status read failed: ${errorText(error)}`);
    }
  }

  async #connect(): Promise<void> {
    if (this.stopped || this.connecting || this.connected) {
      return;
    }
    this.connecting = true;
    this.#teardown();
    let device: TuyaDevice;
    try {
      device = this.factory({
        ...this.options,
        issueGetOnConnect: true,
        issueRefreshOnConnect: false,
      });
    } catch (error) {
      // Bad id/key: tuyapi throws in its constructor. Nothing to retry.
      this.connecting = false;
      this.log.error(`[${this.name}] ${errorText(error)}`);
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
    device.on('error', (error: unknown) => {
      // tuyapi reports socket and protocol problems here; a lost socket also emits 'disconnected'.
      this.log.debug(`[${this.name}] ${errorText(error)}`);
    });
    device.on('data', (payload: unknown) => this.#payload(payload));
    device.on('dp-refresh', (payload: unknown) => this.#payload(payload));
    // A socket that opens but never finishes the handshake (wrong protocol version) would
    // otherwise leave the link waiting for ever.
    const watchdog = setTimeout(() => {
      if (device === this.device && !this.connected) {
        this.connecting = false;
        this.#lost(`no handshake within ${this.handshakeTimeoutMs / 1000} s, check the protocol version and local key`);
      }
    }, this.handshakeTimeoutMs);
    watchdog.unref();
    try {
      await device.connect();
    } catch (error) {
      if (device === this.device && !this.connected) {
        this.connecting = false;
        this.#lost(errorText(error));
      }
    } finally {
      clearTimeout(watchdog);
      if (device === this.device) {
        this.connecting = false;
      }
    }
  }

  #payload(payload: unknown): void {
    // 3.1-3.3 put the datapoints in `dps`; 3.4/3.5 status pushes nest them in `data.dps`.
    const p = payload as { dps?: unknown; data?: { dps?: unknown } } | null | undefined;
    const dps = p?.dps ?? p?.data?.dps;
    if (dps && typeof dps === 'object' && Object.keys(dps).length > 0) {
      this.emit('dps', dps as Dps);
    }
  }

  #lost(reason: string): void {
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
    const delay = BACKOFF_S[Math.min(this.failures, BACKOFF_S.length - 1)]!;
    this.failures += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.#connect(), delay * 1000);
    this.reconnectTimer.unref();
  }

  #teardown(): void {
    const device = this.device;
    this.device = null;
    if (device) {
      device.removeAllListeners();
      device.on('error', () => {}); // a late socket error must not become an uncaught exception
      try {
        device.disconnect();
        // Before the handshake completes tuyapi's disconnect() does nothing, and it turned the
        // socket timeout off when TCP connected: close the socket here, or a half-open connection
        // keeps one of the breaker's few local slots while the next attempt starts.
        device.client?.destroy();
        device.connectPromise?.reject?.(new Error('connection abandoned'));
      } catch {
        // already closed
      }
    }
  }

  #startPolling(): void {
    this.#stopPolling();
    this.pollTimer = setInterval(() => void this.poll(), this.pollMs);
    this.pollTimer.unref();
  }

  #stopPolling(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }
}

/** The message of an error, or the value itself as text. */
export function errorText(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }
  if (error instanceof Error) {
    return error.message;
  }
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : String(error);
}
