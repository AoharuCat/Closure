import net from 'node:net';

/**
 * Zero-dependency RFC 1928 / RFC 1929 SOCKS5 local loopback auth bridge.
 *
 * Why this exists:
 * Chromium's native network stack supports `socks5://` (with remote DNS via ATYP=0x03)
 * but does NOT support SOCKS5 username/password authentication (RFC 1929).
 *
 * This bridge listens strictly on `127.0.0.1:<ephemeral>` accepting local NO-AUTH
 * SOCKS5 CONNECT requests from Electron/Chromium, authenticates against the configured
 * upstream SOCKS5 proxy using RFC 1929 username/password subnegotiation, forwards the
 * original CONNECT request verbatim (preserving remote DNS hostnames), and relays TCP
 * streams bidirectionally.
 */

const SOCKS5_VERSION = 0x05;
const SOCKS5_AUTH_NONE = 0x00;
const SOCKS5_AUTH_USERPASS = 0x02;
const SOCKS5_AUTH_NO_ACCEPTABLE = 0xff;
const SOCKS5_CMD_CONNECT = 0x01;
const SOCKS5_ATYP_IPV4 = 0x01;
const SOCKS5_ATYP_DOMAIN = 0x03;
const SOCKS5_ATYP_IPV6 = 0x04;
const RFC1929_VERSION = 0x01;
const MAX_RFC1929_CRED_BYTES = 255;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONCURRENT_CONNECTIONS = 128;

export interface Socks5AuthBridgeOptions {
  readonly upstreamHost: string;
  readonly upstreamPort: number;
  readonly username: string;
  readonly password: string;
  readonly handshakeTimeoutMs?: number;
  readonly maxConnections?: number;
}

export interface Socks5AuthBridgeHandle {
  readonly localHost: '127.0.0.1';
  readonly localPort: number;
  readonly localProxyUrl: string;
  readonly upstreamKey: string;
  close(): Promise<void>;
}

function buildSocks5ErrorReply(replyCode: number): Buffer {
  return Buffer.from([SOCKS5_VERSION, replyCode, 0x00, SOCKS5_ATYP_IPV4, 0, 0, 0, 0, 0, 0]);
}

function createBufferedReader(socket: net.Socket, timeoutMs: number) {
  let buffer: Buffer = Buffer.alloc(0);
  let closed = false;
  let failure: Error | null = null;
  let pending: {
    needed: number;
    resolve: (chunk: Buffer) => void;
    reject: (err: Error) => void;
  } | null = null;

  const timer = setTimeout(() => {
    fail(new Error('socks5-bridge-handshake-timeout'));
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    socket.off('data', onData);
    socket.off('error', onError);
    socket.off('close', onClose);
    socket.off('end', onEnd);
  };

  const fail = (err: Error) => {
    if (closed) return;
    closed = true;
    failure = err;
    cleanup();
    if (pending) {
      const { reject } = pending;
      pending = null;
      reject(err);
    }
  };

  const tryFulfill = () => {
    if (!pending) return;
    if (buffer.length >= pending.needed) {
      const { needed, resolve } = pending;
      pending = null;
      const out = buffer.subarray(0, needed);
      buffer = buffer.subarray(needed);
      resolve(out);
    }
  };

  const onData = (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    tryFulfill();
  };
  const onError = (err: Error) => fail(err);
  const onClose = () => fail(new Error('socks5-bridge-socket-closed'));
  const onEnd = () => fail(new Error('socks5-bridge-socket-ended'));

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  socket.on('end', onEnd);

  return {
    readExact(length: number): Promise<Buffer> {
      if (length === 0) return Promise.resolve(Buffer.alloc(0));
      if (buffer.length >= length) {
        const out = buffer.subarray(0, length);
        buffer = buffer.subarray(length);
        return Promise.resolve(out);
      }
      if (closed) {
        return Promise.reject(failure ?? new Error('socks5-bridge-socket-closed'));
      }
      return new Promise<Buffer>((resolve, reject) => {
        pending = { needed: length, resolve, reject };
      });
    },
    detach(): Buffer {
      cleanup();
      const leftover = buffer;
      buffer = Buffer.alloc(0);
      return leftover;
    },
  };
}

function connectUpstream(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error('socks5-upstream-connect-timeout'));
    }, timeoutMs);

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

async function handleClientSocket(
  client: net.Socket,
  options: Socks5AuthBridgeOptions,
  userBuf: Buffer,
  passBuf: Buffer,
  activeSockets: Set<net.Socket>,
): Promise<void> {
  const timeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const clientReader = createBufferedReader(client, timeoutMs);
  let upstream: net.Socket | undefined;

  const destroyBoth = () => {
    if (!client.destroyed) client.destroy();
    if (upstream && !upstream.destroyed) upstream.destroy();
  };

  try {
    // 1. Client greeting: [VER=5, NMETHODS, ...METHODS]
    const greetHeader = await clientReader.readExact(2);
    if (greetHeader[0] !== SOCKS5_VERSION || greetHeader[1] === 0) {
      destroyBoth();
      return;
    }
    const methods = await clientReader.readExact(greetHeader[1]!);
    if (!methods.includes(SOCKS5_AUTH_NONE)) {
      client.end(Buffer.from([SOCKS5_VERSION, SOCKS5_AUTH_NO_ACCEPTABLE]));
      return;
    }
    client.write(Buffer.from([SOCKS5_VERSION, SOCKS5_AUTH_NONE]));

    // 2. Client request: [VER=5, CMD, RSV=0, ATYP, DST.ADDR, DST.PORT]
    const reqHead = await clientReader.readExact(4);
    if (reqHead[0] !== SOCKS5_VERSION) {
      destroyBoth();
      return;
    }
    const cmd = reqHead[1]!;
    const atyp = reqHead[3]!;
    let addrAndPort: Buffer;
    if (atyp === SOCKS5_ATYP_IPV4) {
      addrAndPort = await clientReader.readExact(4 + 2);
    } else if (atyp === SOCKS5_ATYP_IPV6) {
      addrAndPort = await clientReader.readExact(16 + 2);
    } else if (atyp === SOCKS5_ATYP_DOMAIN) {
      const lenBuf = await clientReader.readExact(1);
      const rest = await clientReader.readExact(lenBuf[0]! + 2);
      addrAndPort = Buffer.concat([lenBuf, rest]);
    } else {
      client.end(buildSocks5ErrorReply(0x08)); // Address type not supported
      return;
    }

    if (cmd !== SOCKS5_CMD_CONNECT) {
      client.end(buildSocks5ErrorReply(0x07)); // Command not supported
      return;
    }

    const rawConnectPacket = Buffer.concat([reqHead, addrAndPort]);

    // 3. Connect to upstream SOCKS5 server and negotiate RFC 1929 auth
    upstream = await connectUpstream(options.upstreamHost, options.upstreamPort, timeoutMs);
    activeSockets.add(upstream);
    upstream.once('close', () => activeSockets.delete(upstream!));
    upstream.on('error', () => {
      if (!client.destroyed) client.destroy();
    });

    const upstreamReader = createBufferedReader(upstream, timeoutMs);
    // Offer RFC 1929 user/pass (0x02) and NO-AUTH (0x00) as fallback if upstream does not require auth.
    upstream.write(Buffer.from([SOCKS5_VERSION, 0x02, SOCKS5_AUTH_USERPASS, SOCKS5_AUTH_NONE]));

    const upMethod = await upstreamReader.readExact(2);
    if (upMethod[0] !== SOCKS5_VERSION) {
      upstreamReader.detach();
      client.end(buildSocks5ErrorReply(0x01));
      destroyBoth();
      return;
    }

    if (upMethod[1] === SOCKS5_AUTH_USERPASS) {
      const authPacket = Buffer.concat([
        Buffer.from([RFC1929_VERSION, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      upstream.write(authPacket);
      const authReply = await upstreamReader.readExact(2);
      if (authReply[0] !== RFC1929_VERSION || authReply[1] !== 0x00) {
        upstreamReader.detach();
        client.end(buildSocks5ErrorReply(0x02)); // Connection not allowed / auth rejected
        destroyBoth();
        return;
      }
    } else if (upMethod[1] !== SOCKS5_AUTH_NONE) {
      upstreamReader.detach();
      client.end(buildSocks5ErrorReply(0x01));
      destroyBoth();
      return;
    }

    // 4. Detach readers, forward CONNECT verbatim, and pipe bidirectionally
    const clientLeftover = clientReader.detach();
    const upstreamLeftover = upstreamReader.detach();

    upstream.write(rawConnectPacket);
    if (clientLeftover.length > 0) upstream.write(clientLeftover);
    if (upstreamLeftover.length > 0) client.write(upstreamLeftover);

    client.pipe(upstream);
    upstream.pipe(client);

    client.once('error', () => {
      if (upstream && !upstream.destroyed) upstream.destroy();
    });
    client.once('close', () => {
      if (upstream && !upstream.destroyed) upstream.destroy();
    });
    upstream.once('close', () => {
      if (!client.destroyed) client.destroy();
    });
  } catch {
    clientReader.detach();
    if (!client.destroyed) {
      try {
        client.end(buildSocks5ErrorReply(0x01));
      } catch {
        // Best-effort close
      }
    }
    destroyBoth();
  }
}

/**
 * Starts a local `127.0.0.1` loopback SOCKS5 bridge that authenticates against
 * an upstream RFC 1929 SOCKS5 proxy. Call `close()` to stop accepting connections
 * and release the ephemeral port cleanly.
 */
export async function createSocks5AuthBridge(
  options: Socks5AuthBridgeOptions,
): Promise<Socks5AuthBridgeHandle> {
  const userBuf = Buffer.from(options.username, 'utf8');
  const passBuf = Buffer.from(options.password, 'utf8');
  if (userBuf.length > MAX_RFC1929_CRED_BYTES || passBuf.length > MAX_RFC1929_CRED_BYTES) {
    throw new Error('SOCKS5 代理用户名或密码超过 RFC 1929 最大长度限制（255 字节）。');
  }

  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONCURRENT_CONNECTIONS;
  const activeSockets = new Set<net.Socket>();
  let closed = false;

  const server = net.createServer((client) => {
    if (closed || activeSockets.size >= maxConnections * 2) {
      client.destroy();
      return;
    }
    activeSockets.add(client);
    client.once('close', () => activeSockets.delete(client));
    client.on('error', () => {
      if (!client.destroyed) client.destroy();
    });
    void handleClientSocket(client, options, userBuf, passBuf, activeSockets);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind local SOCKS5 auth bridge on 127.0.0.1');
  }

  const localPort = address.port;
  const hostFmt = options.upstreamHost.includes(':')
    ? `[${options.upstreamHost}]`
    : options.upstreamHost;
  const upstreamKey = `socks5://${hostFmt}:${options.upstreamPort}`;

  return {
    localHost: '127.0.0.1',
    localPort,
    localProxyUrl: `socks5://127.0.0.1:${localPort}`,
    upstreamKey,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const sock of activeSockets) {
        if (!sock.destroyed) sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
