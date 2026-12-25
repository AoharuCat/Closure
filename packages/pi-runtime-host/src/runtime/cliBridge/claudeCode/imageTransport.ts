import { createHash, randomBytes } from 'node:crypto';
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import type { CliTurnInput } from '@closure/shared-contracts';
import type { ClaudeInputBlock } from '@closure/model-protocols/claudeCodeCli/transcript';
import type { ClaudeImageRequestSource } from './environment';
import { createClaudeImageBodyBinding, type ClaudeOriginalImage } from './imageRequestBody';
import { abortable, abortError } from './process';
import { resolveDarwinSystemProxy as resolveMacosSystemProxy } from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import { AntigravityProxiedHttpsAgent } from '../antigravityProxy';

export interface ClaudeImageTransportOptions {
  readonly source: ClaudeImageRequestSource;
  readonly images: readonly ClaudeOriginalImage[];
  readonly input: CliTurnInput;
  readonly signal: AbortSignal;
  readonly assertSource: (signal: AbortSignal) => Promise<void>;
  readonly admitMedia: () => Promise<void>;
  readonly toolNames: () => readonly string[];
  readonly onFailure: (error: Error) => void;
}
export interface ClaudeImageTransport {
  readonly baseURL: string;
  readonly failure: Error | undefined;
  input(
    content: readonly ClaudeInputBlock[],
  ): ReturnType<ReturnType<typeof createClaudeImageBodyBinding>['input']>;
  bindModel(model: string): void;
  registerToolResult(callId: string, images: readonly { data: string; mimeType: string }[]): void;
  close(): Promise<void>;
}
/** A network-only seam for credential-isolated tests, never a renderer/config option. */
export type ClaudeImageRequest = (
  url: URL,
  options: RequestOptions,
  response: (message: IncomingMessage) => void,
) => ClientRequest;
export type ClaudeImageTransportFactory = typeof createClaudeImageTransport;
const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

/** One prepared invocation's image-only transport. SDK remains the sole model loop. */
export async function createClaudeImageTransport(
  options: ClaudeImageTransportOptions,
  network?: { request: ClaudeImageRequest },
): Promise<ClaudeImageTransport> {
  const endpoint = new URL(options.source.endpoint);
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash
  )
    throw new Error('claude-cli-image-endpoint-invalid');
  const prefix = '/closure-image-' + randomBytes(32).toString('hex');
  const binding = createClaudeImageBodyBinding(
    options.images,
    options.input.mode === 'closure-tools',
  );
  const native = JSON.stringify(options.input.nativeReference);
  const identity = [
    options.input.projectPath,
    options.input.sessionId,
    options.input.requestId,
    options.input.modelId,
    options.input.executable,
    options.input.configRef,
  ];
  const budget = JSON.stringify(options.input.budget),
    cap = options.input.maxOutputTokens;
  const source = Object.freeze({
    endpoint: options.source.endpoint,
    authentication: Object.freeze({ ...options.source.authentication }),
    ...(options.source.companionAuthentication
      ? { companionAuthentication: Object.freeze({ ...options.source.companionAuthentication }) }
      : {}),
  });
  const clients = new Set<ClientRequest>(),
    sockets = new Set<Socket>();
  const releasedRequests = new Set<string>();
  let closed = false,
    model: string | undefined,
    failure: Error | undefined,
    closing: Promise<void> | undefined,
    active = 0;
  const current = () => {
    if (options.signal.aborted) throw options.signal.reason ?? abortError();
    if (closed) throw new Error('claude-cli-image-epoch-closed');
    const actual = [
      options.input.projectPath,
      options.input.sessionId,
      options.input.requestId,
      options.input.modelId,
      options.input.executable,
      options.input.configRef,
    ];
    if (
      JSON.stringify(actual) !== JSON.stringify(identity) ||
      JSON.stringify(options.input.nativeReference) !== native ||
      JSON.stringify(options.input.budget) !== budget ||
      options.input.maxOutputTokens !== cap
    )
      throw new Error('claude-cli-image-native-binding-changed');
  };
  const checkSource = async (signal = options.signal) => {
    current();
    if (signal.aborted) throw signal.reason ?? abortError();
    await abortable(options.assertSource(signal), signal);
    current();
    if (signal.aborted) throw signal.reason ?? abortError();
  };
  const release = async (signal = options.signal) => {
    await checkSource(signal);
    await abortable(options.admitMedia(), signal);
    await checkSource(signal);
  };
  const failed = (error: unknown) => {
    if (closed || options.signal.aborted) return;
    failure ??= error instanceof Error ? error : new Error('claude-cli-image-transport-failed');
    options.onFailure(failure);
  };
  const authentication = (request: IncomingMessage) => {
    const expected = source.authentication;
    if (request.headers[expected.header] !== expected.value)
      throw new Error('claude-cli-image-authentication-changed');
    const other = expected.header === 'authorization' ? 'x-api-key' : 'authorization';
    const companion = source.companionAuthentication;
    if (
      request.headers[other] !== undefined &&
      (!companion || companion.header !== other || request.headers[other] !== companion.value)
    )
      throw new Error('claude-cli-image-authentication-changed');
  };
  const handle = async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    const rawURL = incoming.url ?? '';
    if (incoming.method !== 'POST' || !rawURL.startsWith(prefix + '/')) {
      outgoing.writeHead(404);
      outgoing.end();
      return;
    }
    if (++active > 8) {
      active--;
      throw new Error('claude-cli-image-request-concurrency-limit');
    }
    const requestController = new AbortController(),
      requestSignal = requestController.signal;
    const clientClosed = new Error('claude-cli-image-client-closed');
    const aborted = () => requestController.abort(options.signal.reason ?? abortError());
    const disconnected = () => {
      if (!outgoing.writableFinished) requestController.abort(clientClosed);
    };
    options.signal.addEventListener('abort', aborted, { once: true });
    incoming.once('aborted', disconnected);
    outgoing.once('close', disconnected);
    outgoing.once('error', disconnected);
    if (options.signal.aborted) aborted();
    try {
      current();
      authentication(incoming);
      if (
        incoming.headers['content-encoding'] &&
        incoming.headers['content-encoding'] !== 'identity'
      )
        throw new Error('claude-cli-image-request-encoding-invalid');
      const suffix = rawURL.slice(prefix.length);
      const target = new URL(endpoint.origin + suffix);
      const basePath = endpoint.pathname.replace(/\/+$/, '');
      if (
        target.origin !== endpoint.origin ||
        ![basePath + '/v1/messages', basePath + '/v1/messages/count_tokens'].includes(
          target.pathname,
        ) ||
        target.pathname + target.search !== suffix
      )
        throw new Error('claude-cli-image-request-path-invalid');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of incoming) {
        current();
        if (requestSignal.aborted) throw requestSignal.reason;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if ((size += bytes.length) > 32 * 1024 * 1024)
          throw new Error('claude-cli-image-request-limit');
        chunks.push(bytes);
      }
      let raw: string;
      try {
        raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      } catch {
        throw new Error('claude-cli-image-request-encoding-invalid');
      }
      if (!model) throw new Error('claude-cli-image-model-not-bound');
      const body = binding.request(
        raw,
        model,
        options.toolNames(),
        cap,
        target.pathname === basePath + '/v1/messages/count_tokens' ? 'count-tokens' : 'generation',
      );
      const requestKey =
        target.pathname + target.search + ':' + createHash('sha256').update(raw).digest('hex');
      if (releasedRequests.has(requestKey) || releasedRequests.size >= 4096)
        throw new Error('claude-cli-image-request-replay-refused');
      releasedRequests.add(requestKey);
      await release(requestSignal); // No upstream connection before native media/source admission.
      const headers = Object.fromEntries(
        Object.entries(incoming.headers).filter(([name]) => !HOP_HEADERS.has(name)),
      );
      headers['content-length'] = String(Buffer.byteLength(body));
      const request =
        network?.request ?? (target.protocol === 'https:' ? httpsRequest : httpRequest);
      const systemProxy =
        !network?.request && target.protocol === 'https:' && !process.env.VITEST
          ? await resolveMacosSystemProxy(target.href).catch(() => undefined)
          : undefined;
      const upstreamAgent =
        systemProxy && systemProxy.protocol === 'http:'
          ? new AntigravityProxiedHttpsAgent(systemProxy.host, systemProxy.port, requestSignal)
          : false;
      await abortable(
        new Promise<void>((resolve, reject) => {
          const upstream = request(
            target,
            { method: 'POST', headers, agent: upstreamAgent, signal: requestSignal },
            (response) => {
              void (async () => {
                if ((response.statusCode ?? 500) >= 300 && (response.statusCode ?? 500) < 400)
                  throw new Error('claude-cli-image-upstream-redirect-refused');
                await checkSource(requestSignal);
                const responseHeaders = Object.fromEntries(
                  Object.entries(response.headers).filter(([name]) => !HOP_HEADERS.has(name)),
                );
                outgoing.writeHead(response.statusCode ?? 502, responseHeaders);
                for await (const chunk of response) {
                  // Response delivery does not mint another input-media round.
                  await checkSource(requestSignal);
                  if (!outgoing.write(chunk))
                    await new Promise<void>((ready, rejectDrain) => {
                      const cleanup = () => {
                        outgoing.removeListener('drain', drained);
                        outgoing.removeListener('close', stopped);
                        outgoing.removeListener('error', stopped);
                        requestSignal.removeEventListener('abort', stopped);
                      };
                      const drained = () => {
                        cleanup();
                        ready();
                      };
                      const stopped = () => {
                        cleanup();
                        rejectDrain(requestSignal.reason ?? clientClosed);
                      };
                      outgoing.once('drain', drained);
                      outgoing.once('close', stopped);
                      outgoing.once('error', stopped);
                      requestSignal.addEventListener('abort', stopped, { once: true });
                      if (requestSignal.aborted || outgoing.destroyed) stopped();
                    });
                }
                current();
                if (requestSignal.aborted) throw requestSignal.reason;
                outgoing.end();
                resolve();
              })().catch((error) => {
                response.destroy();
                reject(error);
              });
            },
          );
          clients.add(upstream);
          const stopUpstream = () => {
            upstream.destroy();
            reject(requestSignal.reason ?? abortError());
          };
          requestSignal.addEventListener('abort', stopUpstream, { once: true });
          upstream.once('close', () => {
            clients.delete(upstream);
            requestSignal.removeEventListener('abort', stopUpstream);
          });
          if (requestSignal.aborted) stopUpstream();
          upstream.once('error', () =>
            reject(
              requestSignal.aborted
                ? (requestSignal.reason ?? abortError())
                : new Error('claude-cli-image-upstream-failed'),
            ),
          );
          upstream.once('socket', (socket) => {
            const connected = async () => {
              try {
                await release(requestSignal);
                current();
                upstream.end(body);
              } catch (error) {
                // Recheck after TCP/TLS connection, before any body.
                upstream.destroy();
                reject(error);
              }
            };
            if (socket.connecting)
              socket.once(
                (socket as Socket & { encrypted?: boolean }).encrypted
                  ? 'secureConnect'
                  : 'connect',
                () => {
                  void connected();
                },
              );
            else void connected();
          });
        }),
        requestSignal,
      );
    } catch (error) {
      if (requestSignal.reason !== clientClosed || options.signal.aborted) throw error;
      // Preserve uncertainty for the terminal carrier check without cancelling
      // an independent in-flight counting/generation response.
      failure ??= clientClosed;
    } finally {
      options.signal.removeEventListener('abort', aborted);
      incoming.removeListener('aborted', disconnected);
      outgoing.removeListener('close', disconnected);
      outgoing.removeListener('error', disconnected);
      active--;
    }
  };
  const server = createServer((incoming, outgoing) => {
    outgoing.on('error', () => undefined); // The exact response owner handles disconnects above.
    void handle(incoming, outgoing).catch((error) => {
      failed(error);
      if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'application/json' });
      outgoing.end(
        '{"type":"error","error":{"type":"api_error","message":"Owned image transport refused"}}',
      );
    });
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = Math.min(server.requestTimeout, 10000);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      closed = true;
      options.signal.removeEventListener('abort', aborted);
      for (const client of clients) client.destroy();
      for (const socket of sockets) socket.destroy();
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
    })());
  const aborted = () => {
    void close().catch(() => undefined);
  };
  current();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  options.signal.addEventListener('abort', aborted, { once: true });
  if (options.signal.aborted) {
    await close();
    throw options.signal.reason ?? abortError();
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    await close();
    throw new Error('claude-cli-image-listener-unavailable');
  }
  const local = new URL(endpoint);
  local.protocol = 'http:';
  local.hostname = '127.0.0.1';
  local.port = String(address.port);
  local.pathname = prefix + endpoint.pathname;
  return {
    baseURL: local.href.replace(/\/$/, ''),
    get failure() {
      return failure;
    },
    input: binding.input,
    bindModel: (value) => {
      current();
      if (!value || value.length > 256 || (model !== undefined && model !== value))
        throw new Error('claude-cli-image-model-binding-invalid');
      model = value;
    },
    registerToolResult: (callId, images) => {
      try {
        current();
        binding.registerToolResult(callId, images);
      } catch (error) {
        failed(error);
        throw error;
      }
    },
    close,
  };
}
