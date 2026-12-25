import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSocks5AuthBridge,
  type Socks5AuthBridgeHandle,
} from '@closure/shell-core/net/socks5AuthBridge';

function createSocketReader(socket: net.Socket) {
  let buf: Buffer = Buffer.alloc(0);
  let pending: {
    count: number;
    resolve: (chunk: Buffer) => void;
    reject: (err: Error) => void;
  } | null = null;
  let failure: Error | null = null;

  const tryFulfill = () => {
    if (pending && buf.length >= pending.count) {
      const { count, resolve } = pending;
      pending = null;
      const out = buf.subarray(0, count);
      buf = buf.subarray(count);
      resolve(out);
    }
  };

  const onData = (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    tryFulfill();
  };
  const onError = (err: Error) => {
    failure = err;
    if (pending) {
      const { reject } = pending;
      pending = null;
      reject(err);
    }
  };
  socket.on('data', onData);
  socket.once('error', onError);

  return {
    read(count: number): Promise<Buffer> {
      if (buf.length >= count) {
        const out = buf.subarray(0, count);
        buf = buf.subarray(count);
        return Promise.resolve(out);
      }
      if (failure) return Promise.reject(failure);
      return new Promise<Buffer>((resolve, reject) => {
        pending = { count, resolve, reject };
      });
    },
    detach(): Buffer {
      socket.off('data', onData);
      socket.off('error', onError);
      const rem = buf;
      buf = Buffer.alloc(0);
      return rem;
    },
  };
}

describe('socks5AuthBridge (RFC 1928 + RFC 1929 local loopback bridge)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn().catch(() => {});
    }
  });

  async function startMockAuthSocks5Server(expectedUser: string, expectedPass: string) {
    let capturedDomain = '';
    let capturedPort = 0;
    const server = net.createServer((sock) => {
      const reader = createSocketReader(sock);
      void (async () => {
        try {
          const head = await reader.read(2);
          const methods = await reader.read(head[1]!);
          if (!methods.includes(0x02)) {
            sock.end(Buffer.from([0x05, 0xff]));
            return;
          }
          sock.write(Buffer.from([0x05, 0x02]));

          // RFC 1929 auth
          const authVerLen = await reader.read(2);
          const user = (await reader.read(authVerLen[1]!)).toString('utf8');
          const passLen = (await reader.read(1))[0]!;
          const pass = (await reader.read(passLen)).toString('utf8');
          if (user !== expectedUser || pass !== expectedPass) {
            sock.end(Buffer.from([0x01, 0x01]));
            return;
          }
          sock.write(Buffer.from([0x01, 0x00]));

          // CONNECT request (expect ATYP=0x03 domain preserved verbatim)
          const reqHead = await reader.read(4);
          if (reqHead[3] === 0x03) {
            const dLen = (await reader.read(1))[0]!;
            capturedDomain = (await reader.read(dLen)).toString('utf8');
            capturedPort = (await reader.read(2)).readUInt16BE(0);
          } else {
            await reader.read(6);
          }
          const leftover = reader.detach();
          // Reply success and act as simple echo tunnel
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (leftover.length > 0) sock.write(Buffer.concat([Buffer.from('ECHO:'), leftover]));
          sock.on('data', (chunk) => sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk])));
        } catch {
          sock.destroy();
        }
      })();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as net.AddressInfo;
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return {
      port: addr.port,
      getCapturedTarget: () => ({ domain: capturedDomain, port: capturedPort }),
    };
  }

  it('authenticates against upstream RFC 1929 SOCKS5 proxy, preserves remote DNS domain, and relays data', async () => {
    const upstream = await startMockAuthSocks5Server('proxy-user', 's3cr3t-pass');
    const bridge: Socks5AuthBridgeHandle = await createSocks5AuthBridge({
      upstreamHost: '127.0.0.1',
      upstreamPort: upstream.port,
      username: 'proxy-user',
      password: 's3cr3t-pass',
    });
    closers.push(() => bridge.close());

    expect(bridge.localHost).toBe('127.0.0.1');
    expect(bridge.localProxyUrl).toBe(`socks5://127.0.0.1:${bridge.localPort}`);

    const client = net.createConnection({ host: '127.0.0.1', port: bridge.localPort });
    const clientReader = createSocketReader(client);
    closers.push(async () => {
      client.destroy();
    });

    // 1. Local client offers NO-AUTH (like Chromium)
    client.write(Buffer.from([0x05, 0x01, 0x00]));
    const greetReply = await clientReader.read(2);
    expect([...greetReply]).toEqual([0x05, 0x00]);

    // 2. Local client sends CONNECT with domain name (remote DNS)
    const domain = Buffer.from('api.example.test', 'utf8');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(443, 0);
    client.write(
      Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]), domain, portBuf]),
    );

    const connectReply = await clientReader.read(10);
    expect(connectReply[0]).toBe(0x05);
    expect(connectReply[1]).toBe(0x00);
    expect(upstream.getCapturedTarget()).toEqual({ domain: 'api.example.test', port: 443 });

    // 3. Tunneled payload flows bidirectionally
    client.write(Buffer.from('hello-tunnel'));
    const echoed = await clientReader.read('ECHO:hello-tunnel'.length);
    expect(echoed.toString('utf8')).toBe('ECHO:hello-tunnel');

    // 4. Closing bridge frees port and rejects new connections
    await bridge.close();
    await expect(
      new Promise<void>((resolve, reject) => {
        const probe = net.createConnection({ host: '127.0.0.1', port: bridge.localPort });
        probe.once('connect', () => {
          probe.destroy();
          resolve();
        });
        probe.once('error', (err) => reject(err));
      }),
    ).rejects.toThrow();
  });

  it('rejects client connection when upstream rejects RFC 1929 credentials and validates 255-byte RFC limit', async () => {
    const upstream = await startMockAuthSocks5Server('right-user', 'right-pass');
    const bridge = await createSocks5AuthBridge({
      upstreamHost: '127.0.0.1',
      upstreamPort: upstream.port,
      username: 'right-user',
      password: 'wrong-password',
    });
    closers.push(() => bridge.close());

    const client = net.createConnection({ host: '127.0.0.1', port: bridge.localPort });
    const clientReader = createSocketReader(client);
    closers.push(async () => {
      client.destroy();
    });

    client.write(Buffer.from([0x05, 0x01, 0x00]));
    expect([...(await clientReader.read(2))]).toEqual([0x05, 0x00]);
    client.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 93, 184, 216, 34, 0x01, 0xbb]));
    const reply = await clientReader.read(10);
    expect(reply[0]).toBe(0x05);
    expect(reply[1]).toBe(0x02); // Auth failure

    await expect(
      createSocks5AuthBridge({
        upstreamHost: '127.0.0.1',
        upstreamPort: upstream.port,
        username: 'a'.repeat(256),
        password: 'ok',
      }),
    ).rejects.toThrow(/255/);
  });
});
