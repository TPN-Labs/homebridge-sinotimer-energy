// A stand-in SVP-688W for end-to-end runs: a TCP server speaking Tuya protocol 3.5 (session key
// negotiation, AES-128-GCM frames) with the breaker's datapoints. Not shipped with the plugin.
//
//   npx tsx test/e2e/fakeBreaker.ts <port> <localKey>
import crypto from 'node:crypto';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const CMD = { NEG_START: 3, NEG_RES: 4, NEG_FINISH: 5, CONTROL: 7, STATUS: 8, HEART_BEAT: 9, DP_QUERY: 10, CONTROL_NEW: 13, DP_QUERY_NEW: 16, DP_REFRESH: 18 } as const;

/** The breaker's datapoints, plus the simulated load in watts. */
export interface FakeState {
  1: number;
  6: string;
  9: number;
  15: number;
  16: boolean;
  47: number;
  watts: number;
}

export interface FakeBreaker {
  port: number;
  state: FakeState;
  close(): void;
}

function phase(volts: number, amps: number, raw: number): string {
  const b = Buffer.alloc(8);
  b.writeUInt16BE(Math.round(volts * 10), 0);
  b.writeUIntBE(Math.round(amps * 1000), 2, 3);
  b.writeUIntBE(raw, 5, 3);
  return b.toString('base64');
}

export function startFakeBreaker({ port = 0, localKey, log = () => {} }: { port?: number; localKey: string; log?: (message: string) => void }): Promise<FakeBreaker> {
  const key = Buffer.from(localKey, 'utf8');
  const state: FakeState = { 1: 123456, 6: phase(230.1, 0, 0), 9: 0, 15: 0, 16: true, 47: 29, watts: 0 };
  const sockets = new Set<{ push: (dps: Record<string, unknown>) => void }>();

  const tick = setInterval(() => {
    // A load that changes every few seconds: 400-1600 W at about PF 0.95, sent at 0.1 W per unit.
    const watts = Math.round(400 + 1200 * Math.abs(Math.sin(Date.now() / 20_000)));
    const volts = 229 + Math.random() * 3;
    state.watts = state[16] ? watts : 0;
    const amps = state.watts / volts / 0.95;
    state[6] = phase(volts, amps, Math.round(state.watts * 10));
    state[1] += state[16] ? 1 : 0; // + 0.01 kWh per tick, fast-forwarded
    for (const s of sockets) {
      s.push({ 6: state[6], 1: state[1] });
    }
  }, 3000);

  const server = net.createServer((socket) => {
    let sessionKey: Buffer | null = null;
    let clientNonce: Buffer | null = null;
    const serverNonce = crypto.randomBytes(16);
    let buffer = Buffer.alloc(0);
    let seq = 1000;

    const send = (cmd: number, seqN: number, plain: Buffer): void => {
      const header = Buffer.alloc(18);
      header.writeUInt32BE(0x6699, 0);
      header.writeUInt16BE(0, 4);
      header.writeUInt32BE(seqN, 6);
      header.writeUInt32BE(cmd, 10);
      header.writeUInt32BE(plain.length + 28, 14);
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-128-gcm', sessionKey ?? key, iv);
      c.setAAD(header.subarray(4, 18));
      const body = Buffer.concat([c.update(plain), c.final()]);
      socket.write(Buffer.concat([header, iv, body, c.getAuthTag(), Buffer.from([0, 0, 0x99, 0x66])]));
    };
    const json = (obj: object, withHeader: boolean): Buffer => {
      const text = Buffer.from(JSON.stringify(obj));
      const head = withHeader ? Buffer.concat([Buffer.from('3.5'), Buffer.alloc(12)]) : Buffer.alloc(0);
      return Buffer.concat([Buffer.alloc(4), head, text]); // 4-byte return code 0
    };
    const ctx = {
      push: (dps: Record<string, unknown>): void => {
        if (sessionKey) {
          send(CMD.STATUS, ++seq, json({ protocol: 4, t: Math.floor(Date.now() / 1000), data: { dps } }, true));
        }
      },
    };
    sockets.add(ctx);

    const handle = (cmd: number, seqN: number, plain: Buffer): void => {
      if (cmd === CMD.NEG_START) {
        clientNonce = plain.subarray(0, 16);
        const mac = crypto.createHmac('sha256', key).update(clientNonce).digest();
        send(CMD.NEG_RES, seqN, Buffer.concat([Buffer.alloc(4), serverNonce, mac]));
      } else if (cmd === CMD.NEG_FINISH) {
        const expected = crypto.createHmac('sha256', key).update(serverNonce).digest();
        if (!clientNonce || !expected.equals(plain.subarray(0, 32))) {
          log('handshake HMAC mismatch');
          socket.destroy();
          return;
        }
        const nonce = clientNonce;
        const xor = Buffer.from(nonce.map((b, i) => b ^ serverNonce[i]!));
        const c = crypto.createCipheriv('aes-128-gcm', key, nonce.subarray(0, 12));
        sessionKey = c.update(xor).subarray(0, 16);
        log('session established');
      } else if (cmd === CMD.HEART_BEAT) {
        send(CMD.HEART_BEAT, seqN, Buffer.alloc(4));
      } else if (cmd === CMD.DP_QUERY_NEW || cmd === CMD.DP_QUERY) {
        const { watts: _watts, ...dps } = state;
        send(cmd, seqN, json({ dps }, false));
      } else if (cmd === CMD.CONTROL_NEW) {
        const body = JSON.parse(plain.subarray(15).toString()) as { data?: { dps?: Partial<FakeState> } };
        const dps = body.data?.dps ?? {};
        log(`control ${JSON.stringify(dps)}`);
        Object.assign(state, dps);
        send(CMD.CONTROL_NEW, seqN, Buffer.alloc(4));
        send(CMD.STATUS, ++seq, json({ protocol: 4, t: Math.floor(Date.now() / 1000), data: { dps } }, true));
      } else if (cmd === CMD.DP_REFRESH) {
        send(CMD.DP_REFRESH, seqN, Buffer.alloc(4));
      } else {
        log(`unhandled command ${cmd}`);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 22) {
        if (buffer.readUInt32BE(0) !== 0x6699) {
          log('bad prefix');
          socket.destroy();
          return;
        }
        const length = buffer.readUInt32BE(14);
        const total = 18 + length + 4;
        if (buffer.length < total) {
          return;
        }
        const frame = buffer.subarray(0, total);
        buffer = buffer.subarray(total);
        const seqN = frame.readUInt32BE(6);
        const cmd = frame.readUInt32BE(10);
        const iv = frame.subarray(18, 30);
        const tag = frame.subarray(18 + length - 16, 18 + length);
        const body = frame.subarray(30, 18 + length - 16);
        try {
          const d = crypto.createDecipheriv('aes-128-gcm', cmd === CMD.NEG_START || cmd === CMD.NEG_FINISH ? key : sessionKey ?? key, iv);
          d.setAAD(frame.subarray(4, 18));
          d.setAuthTag(tag);
          handle(cmd, seqN, Buffer.concat([d.update(body), d.final()]));
        } catch (error) {
          log(`decrypt failed for command ${cmd}: ${(error as Error).message}`);
          socket.destroy();
          return;
        }
      }
    });
    socket.on('close', () => sockets.delete(ctx));
    socket.on('error', () => {});
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: typeof address === 'object' && address ? address.port : port,
        state,
        close: () => {
          clearInterval(tick);
          server.close();
        },
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [port = '6668', localKey = '0123456789abcdef'] = process.argv.slice(2);
  const fake = await startFakeBreaker({ port: Number(port), localKey, log: (m) => console.log(`[fake] ${m}`) });
  console.log(`[fake] SVP-688W on 127.0.0.1:${fake.port}`);
}
