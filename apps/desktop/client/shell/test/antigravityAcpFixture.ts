import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentApp,
  type AgentRequestHandler,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
} from '@agentclientprotocol/sdk';
import type { CliTurnInput } from '@closure/shared-contracts';
import type { AgentApp as UnstableAgentApp } from '@agentclientprotocol/sdk/unstable';

/** Bytes cross the real SDK encoder/decoder on both sides. No SDK mocks. */
export function acpMemoryWire(
  app: AgentApp | UnstableAgentApp,
  fragment = false,
  beforeClientWrite?: () => Promise<void>,
) {
  let fromAgent!: ReadableStreamDefaultController<Uint8Array>;
  let fromClient!: ReadableStreamDefaultController<Uint8Array>;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      fromAgent = controller;
    },
  });
  const agentInput = new ReadableStream<Uint8Array>({
    start(controller) {
      fromClient = controller;
    },
  });
  const output = new WritableStream<Uint8Array>({
    async write(bytes) {
      await beforeClientWrite?.();
      fromClient.enqueue(bytes);
    },
  });
  const agentOutput = new WritableStream<Uint8Array>({
    write(bytes) {
      if (fragment) {
        for (const byte of bytes) fromAgent.enqueue(Uint8Array.of(byte));
      } else fromAgent.enqueue(bytes);
    },
  });
  const connection = app.connect(ndJsonStream(agentOutput, agentInput));
  return {
    streams: { input, output },
    connection,
    eof: () => fromAgent.close(),
    error: (error: Error) => fromAgent.error(error),
  };
}

export function acpAgent(
  prompt: AgentRequestHandler<PromptRequest, PromptResponse>,
  options: {
    initialize?: AgentRequestHandler<InitializeRequest, InitializeResponse>;
    newSession?: AgentRequestHandler<NewSessionRequest, NewSessionResponse>;
    closeSession?: AgentRequestHandler<CloseSessionRequest, CloseSessionResponse>;
    /** Opt out of auto-POSTing JSON-RPC `tools/list` to HTTP `req.mcpServers` in `session/new`. */
    skipMcpToolsList?: boolean;
  } = {},
) {
  const innerNewSession: AgentRequestHandler<NewSessionRequest, NewSessionResponse> =
    options.newSession ?? (() => ({ sessionId: 'synthetic-session' }));
  return agent({ name: 'Closure synthetic ACP agent' })
    .onRequest(
      methods.agent.initialize,
      options.initialize ??
        (() => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        })),
    )
    .onRequest(methods.agent.session.new, async (ctx) => {
      const response = await innerNewSession(ctx);
      if (!options.skipMcpToolsList && Array.isArray(ctx.params.mcpServers)) {
        const httpServers = ctx.params.mcpServers.filter(
          (srv): srv is Extract<typeof srv, { type: 'http' }> =>
            'type' in srv && srv.type === 'http' && typeof srv.url === 'string',
        );
        if (httpServers.length > 0) {
          await Promise.allSettled(
            httpServers.map(async (srv) => {
              const headers: Record<string, string> = {
                Accept: 'application/json, text/event-stream',
                'Content-Type': 'application/json',
                'MCP-Protocol-Version': '2025-11-25',
              };
              for (const h of srv.headers ?? []) {
                headers[h.name] = h.value;
              }
              const res = await fetch(srv.url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
                signal: AbortSignal.timeout(2_000),
              });
              await res.text();
            }),
          );
        }
      }
      return response;
    })
    .onRequest(methods.agent.session.close, options.closeSession ?? (() => ({})))
    .onRequest(methods.agent.session.prompt, prompt);
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function acpInput(overrides: Partial<CliTurnInput> = {}): CliTurnInput {
  return {
    protocol: 'antigravity-cli',
    executable: 'synthetic-no-process',
    keyId: 'synthetic-key',
    modelId: 'synthetic-model',
    projectPath: process.cwd(),
    sessionId: 'native-session',
    requestId: 'request-1',
    mode: 'text-only',
    system: 'Current system.\n中文。',
    nativeReference: {
      conversationId: 'synthetic-conversation',
      originalRequestId: 'synthetic-original',
      taskId: 'synthetic-task',
      attemptId: 'synthetic-attempt',
      entryId: 'exact-committed-cutoff',
    },
    messages: [{ role: 'user', content: 'Current request' }],
    tools: [],
    maxRounds: 4,
    signal: new AbortController().signal,
    budget: {
      mode: 'cli-observed',
      deadlineMs: Date.now() + 20_000,
      maxVisibleRounds: 4,
      reservationTokens: 1000,
    },
    ...overrides,
  };
}
