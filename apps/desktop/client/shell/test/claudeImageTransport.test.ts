import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, request, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { CliTurnInput } from '@closure/shared-contracts';
import {
  createClaudeImageTransport,
  type ClaudeImageTransportOptions,
} from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/imageTransport';
import type { ClaudeOriginalImage } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/imageRequestBody';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const original: ClaudeOriginalImage = {
  image: {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
  },
  origin: { messageIndex: 0, role: 'user', partIndex: 0 },
};
const sse =
  'event: message_start\ndata: {"type":"message_start","usage":{"input_tokens":10}}\n\n' +
  'event: content_block_delta\ndata: {"type":"text_delta","text":"Owned 中"}\n\n';
async function fixture(
  extra: Partial<ClaudeImageTransportOptions> = {},
  status = 200,
  respond?: (response: ServerResponse, url: string) => void,
  toolResults = false,
) {
  const received: { url?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const connections = vi.fn();
  const server = createServer(async (incoming, outgoing) => {
    incoming.setEncoding('utf8');
    let body = '';
    for await (const part of incoming) body += part;
    received.push({ url: incoming.url, headers: incoming.headers, body });
    if (respond) {
      respond(outgoing, incoming.url ?? '');
      return;
    }
    outgoing.writeHead(status, {
      'content-type': 'text/event-stream',
      ...(status === 302 ? { location: 'http://127.0.0.1:1/forbidden' } : {}),
    });
    outgoing.end(sse);
  });
  server.on('connection', connections);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('owned-address');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const controller = new AbortController();
  const input: CliTurnInput = {
    protocol: 'claude-code-cli',
    executable: 'owned.exe',
    keyId: 'owned',
    modelId: 'alias',
    projectPath: 'owned-project',
    sessionId: 'owned-session',
    requestId: 'owned-request',
    mode: toolResults ? 'closure-tools' : 'text-only',
    system: 'Owned',
    messages: [{ role: 'user', content: 'Owned' }],
    tools: [],
    maxRounds: 1,
    maxOutputTokens: 512,
    budget: {
      mode: 'cli-observed',
      maxVisibleRounds: 1,
      deadlineMs: Date.now() + 10000,
      reservationTokens: 65536,
    },
    nativeReference: {
      conversationId: 'owned',
      taskId: 'owned-task',
      attemptId: 'owned-attempt',
      originalRequestId: 'owned-original',
    },
    signal: controller.signal,
  };
  const source = {
    endpoint: 'http://127.0.0.1:' + address.port + '/original-prefix',
    authentication: { header: 'x-api-key' as const, value: 'owned-captured-key' },
  };
  const options = {
    source,
    images: [original],
    input,
    signal: controller.signal,
    assertSource: vi.fn(async () => undefined),
    admitMedia: vi.fn(async () => undefined),
    toolNames: () => [],
    onFailure: (error: Error) => controller.abort(error),
    ...extra,
  };
  const transport = await createClaudeImageTransport(options);
  cleanup.push(transport.close);
  transport.bindModel('wire-alias');
  const content = transport.input([original.image]);
  const raw = JSON.stringify({
    model: 'wire-alias',
    max_tokens: 512,
    messages: [{ role: 'user', content }],
    metadata: { keep: 'owned' },
  });
  const post = (
    body = raw,
    url = transport.baseURL + '/v1/messages?beta=true',
    headers: IncomingHttpHeaders = { 'x-api-key': 'owned-captured-key' },
  ) =>
    new Promise<{ status: number; body: string }>((resolve) => {
      const pending = request(
        url,
        { method: 'POST', headers: { ...headers, 'content-type': 'application/json' } },
        (response) => {
          response.setEncoding('utf8');
          let text = '';
          response.on('data', (part) => {
            text += part;
          });
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
          response.on('error', () => resolve({ status: 0, body: text }));
        },
      );
      pending.on('error', () => resolve({ status: 0, body: '' }));
      pending.end(body);
    });
  return { transport, received, connections, options, input, controller, post, raw, source };
}

describe('Claude owned image-only HTTP transport', () => {
  it('routes count_tokens without generation max_tokens while retaining original images/auth/source checks', async () => {
    const f = await fixture(),
      count = JSON.parse(f.raw);
    delete count.max_tokens;
    expect(
      (await f.post(JSON.stringify(count), f.transport.baseURL + '/v1/messages/count_tokens'))
        .status,
    ).toBe(200);
    expect(f.received).toHaveLength(1);
    expect(f.received[0].url).toBe('/original-prefix/v1/messages/count_tokens');
    expect(JSON.parse(f.received[0].body).messages[0].content).toEqual([original.image]);
    expect(f.received[0].headers['x-api-key']).toBe('owned-captured-key');
    expect(f.options.admitMedia).toHaveBeenCalledTimes(2);
    await f.post(JSON.stringify(count));
    expect(f.received).toHaveLength(1);
    expect(f.transport.failure?.message).toBe('claude-cli-image-request-model-controls-mismatch');
  });
  it('ships consecutive twelve-frame tool results through the real local HTTP transport after SDK transformation', async () => {
    const f = await fixture({}, 200, undefined, true);
    const body = JSON.parse(f.raw);
    const batches = ['native-call', 'next-observation'].map((callId) =>
      Array.from({ length: 12 }, (_, index) => ({
        mimeType: 'image/png',
        data: Buffer.from(callId + ':' + index).toString('base64'),
      })),
    );
    for (const [index, callId] of ['native-call', 'next-observation'].entries()) {
      f.transport.registerToolResult(callId, batches[index]);
      body.messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: callId,
            content: batches[index].map(() => ({
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: 'c2RrLXJlc2l6ZWQ=' },
            })),
          },
        ],
      });
      expect((await f.post(JSON.stringify(body))).status).toBe(200);
      const sent = JSON.parse(f.received[index].body);
      expect(sent.messages[0].content[0].source).toEqual(original.image.source);
      for (let batchIndex = 0; batchIndex <= index; batchIndex++) {
        expect(
          sent.messages[batchIndex + 1].content[0].content.map(
            (part: { source: unknown }) => part.source,
          ),
        ).toEqual(
          batches[batchIndex].map((image) => ({
            type: 'base64',
            media_type: image.mimeType,
            data: image.data,
          })),
        );
      }
    }
    expect(f.options.admitMedia).toHaveBeenCalled();
    expect(f.received).toHaveLength(2);
  });
  it('refuses an over-budget tool observation explicitly before MCP release or an upstream connection', async () => {
    const f = await fixture({}, 200, undefined, true);
    expect(() =>
      f.transport.registerToolResult('large-observation', [
        { mimeType: 'image/png', data: Buffer.alloc(8 * 1024 * 1024).toString('base64') },
      ]),
    ).toThrow('claude-cli-image-context-bytes-limit-exceeded');
    expect(f.transport.failure?.message).toBe('claude-cli-image-context-bytes-limit-exceeded');
    expect(f.controller.signal.aborted).toBe(true);
    expect(f.received).toHaveLength(0);
    expect(f.connections).not.toHaveBeenCalled();
  });
  it('closes only an abandoned response upstream, releases its blocked drain, and leaves a concurrent count alive', async () => {
    let first!: () => void,
      counted!: () => void,
      ended!: () => void,
      countResponse: ServerResponse | undefined;
    const receivedFirst = new Promise<void>((resolve) => {
        first = resolve;
      }),
      receivedCount = new Promise<void>((resolve) => {
        counted = resolve;
      }),
      upstreamClosed = new Promise<void>((resolve) => {
        ended = resolve;
      });
    const f = await fixture({}, 200, (response, url) => {
      if (url.endsWith('/count_tokens')) {
        countResponse = response;
        counted();
        return;
      }
      response.once('close', ended);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(Buffer.alloc(2 * 1024 * 1024, 120));
    });
    let disconnect!: () => void;
    const pending = request(
      f.transport.baseURL + '/v1/messages',
      { method: 'POST', headers: { 'x-api-key': 'owned-captured-key' } },
      (response) => {
        response.once('data', () => {
          response.pause();
          disconnect = () => {
            response.destroy();
            pending.destroy();
          };
          first();
        });
        response.on('error', () => undefined);
      },
    );
    pending.on('error', () => undefined);
    cleanup.push(async () => {
      pending.destroy();
    });
    pending.end(f.raw);
    await receivedFirst;
    const count = JSON.parse(f.raw);
    delete count.max_tokens;
    const counting = f.post(
      JSON.stringify(count),
      f.transport.baseURL + '/v1/messages/count_tokens',
    );
    await receivedCount;
    disconnect();
    await upstreamClosed;
    expect(f.controller.signal.aborted).toBe(false);
    expect(countResponse?.destroyed).toBe(false);
    countResponse!.writeHead(200, { 'content-type': 'application/json' });
    countResponse!.end('{"input_tokens":23}');
    expect(await counting).toEqual({ status: 200, body: '{"input_tokens":23}' });
    expect(f.transport.failure?.message).toBe('claude-cli-image-client-closed');
  });
  it('pins exact path/auth/model, restores only the image source and forwards SSE bytes intact', async () => {
    const f = await fixture(),
      result = await f.post();
    expect(result).toEqual({ status: 200, body: sse });
    expect(f.received).toHaveLength(1);
    expect(f.received[0].url).toBe('/original-prefix/v1/messages?beta=true');
    expect(f.received[0].headers['x-api-key']).toBe('owned-captured-key');
    const body = JSON.parse(f.received[0].body);
    expect(body.messages[0].content).toEqual([original.image]);
    expect(body.metadata).toEqual({ keep: 'owned' });
    expect(body.model).toBe('wire-alias');
    expect(f.received[0].body).not.toContain('closure-input.invalid');
    expect(f.options.admitMedia).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.options.assertSource).mock.calls.length).toBeGreaterThanOrEqual(5);
  });
  it('performs no body release when native admission or source is refused', async () => {
    for (const kind of ['native', 'source'] as const) {
      const denied = vi.fn(async () => {
        throw new Error('owned-' + kind + '-refused');
      });
      const f = await fixture(
        kind === 'native' ? { admitMedia: denied } : { assertSource: denied },
      );
      await f.post();
      expect(f.received).toHaveLength(0);
      expect(f.connections).not.toHaveBeenCalled();
      expect(f.transport.failure?.message).toBe('owned-' + kind + '-refused');
    }
  });
  it('rechecks after connection before body; source drift yields zero upstream requests', async () => {
    let checks = 0;
    const f = await fixture({
      assertSource: vi.fn(async () => {
        if (++checks >= 3) throw new Error('owned-after-connect-source-changed');
      }),
    });
    await f.post();
    expect(f.connections).toHaveBeenCalledTimes(1);
    expect(f.received).toHaveLength(0);
    expect(f.transport.failure?.message).toBe('owned-after-connect-source-changed');
  });
  it('refuses foreign auth, model, image URL and endpoint paths with zero release', async () => {
    for (const kind of ['auth', 'model', 'image', 'path'] as const) {
      const f = await fixture();
      const body = JSON.parse(f.raw);
      if (kind === 'model') body.model = 'foreign-model';
      if (kind === 'image')
        body.messages[0].content[0].source.url = 'https://foreign.invalid/image';
      await f.post(
        JSON.stringify(body),
        kind === 'path' ? f.transport.baseURL + '/foreign' : undefined,
        kind === 'auth' ? { authorization: 'Bearer foreign' } : undefined,
      );
      expect(f.received).toHaveLength(0);
      expect(f.connections).not.toHaveBeenCalled();
    }
  });
  it('refuses a duplicate HTTP body without reclassifying HTTP count as visible rounds', async () => {
    const f = await fixture();
    expect((await f.post()).status).toBe(200);
    await f.post();
    expect(f.received).toHaveLength(1);
    expect(f.transport.failure?.message).toBe('claude-cli-image-request-replay-refused');
  });
  it('invalidates old epoch URLs on rebuild and refuses closed/changed native bindings', async () => {
    const old = await fixture(),
      next = await fixture();
    await next.post(old.raw);
    expect(next.received).toHaveLength(0);
    await old.transport.close();
    expect((await old.post()).status).toBe(0);
    expect(old.received).toHaveLength(0);
    const changed = await fixture();
    Object.assign(changed.input, { projectPath: 'foreign-project' });
    await changed.post();
    expect(changed.received).toHaveLength(0);
  });
  it('freezes opaque auth and original finite controls independently of mutable caller objects', async () => {
    const auth = await fixture();
    auth.source.authentication.value = 'foreign-rotation';
    await auth.post(undefined, undefined, { 'x-api-key': 'foreign-rotation' });
    expect(auth.received).toHaveLength(0);
    expect(auth.transport.failure?.message).toBe('claude-cli-image-authentication-changed');
    for (const kind of ['cap', 'rounds'] as const) {
      const f = await fixture();
      if (kind === 'cap') Object.assign(f.input, { maxOutputTokens: 1024 });
      else Object.assign(f.input.budget, { maxVisibleRounds: 2 });
      await f.post();
      expect(f.received).toHaveLength(0);
      expect(f.connections).not.toHaveBeenCalled();
      expect(f.transport.failure?.message).toBe('claude-cli-image-native-binding-changed');
    }
  });
  it('preserves cancellation/deadline and rejects redirected upstreams', async () => {
    const cancelled = await fixture();
    cancelled.controller.abort(new Error('owned-cancelled'));
    await cancelled.post();
    expect(cancelled.received).toHaveLength(0);
    const expired = await fixture();
    Object.assign(expired.input.budget, { deadlineMs: Date.now() - 1 });
    await expired.post();
    expect(expired.received).toHaveLength(0);
    const redirected = await fixture({}, 302);
    await redirected.post();
    expect(redirected.received).toHaveLength(1);
    expect(redirected.transport.failure?.message).toBe(
      'claude-cli-image-upstream-redirect-refused',
    );
  });
});
