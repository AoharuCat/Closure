import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityAcpMcpHttp } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpHttp';
import { createAntigravityAcpTurn } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { acpAgent, acpInput, acpMemoryWire } from './antigravityAcpFixture';

const endpoints: Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>>[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (endpoints.length) await endpoints.pop()!.close();
});

const sampleFace = [
  {
    name: 'read_chapters',
    description: 'Read chapter content',
    inputSchema: {
      type: 'object',
      properties: { chapterId: { type: 'string' } },
      required: ['chapterId'],
      additionalProperties: false,
    },
  },
];

async function createHttpFixture() {
  const endpoint = await createAntigravityAcpMcpHttp({
    tools: sampleFace,
    token: randomUUID(),
    dispatch: async () => ({ ok: true as const, output: 'OK' }),
    assertCurrent: async () => {},
    onError: () => {},
  });
  endpoints.push(endpoint);
  let seq = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(endpoint.serverUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
        ...endpoint.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
    });
    expect(res.status).toBe(200);
    return res.text();
  };
  return { endpoint, rpc };
}

describe('BUG-P0-32B: cold-start ACP MCP readiness recycle and retire guard', () => {
  it('recycles once on persistent timeout, invokes fallback probe on each attempt, fails closed, and never calls session/prompt on 0 tools', async () => {
    const fxSilent = await createHttpFixture();
    const timeoutProbe = vi.fn(async () => {});
    const silentPrompt = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    const silentWire = acpMemoryWire(acpAgent(silentPrompt, { skipMcpToolsList: true }));
    const silentTurn = createAntigravityAcpTurn({
      streams: silentWire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [
          {
            id: 'read_chapters',
            description: 'Read chapter content',
            parametersJson: sampleFace[0]!.inputSchema,
          },
        ],
      }),
      callbacks: {
        onDelta: () => {},
        onUsage: () => {},
        onVisibleRound: () => {},
        onAssistant: async () => [],
      },
      assertCurrent: async () => {},
      mcpReadiness: fxSilent.endpoint,
      coldMcpToolsListWaitMs: 35,
      onColdMcpToolsListTimeout: timeoutProbe,
    });
    const silentStart = Date.now();
    try {
      await expect(silentTurn.run([fxSilent.endpoint.toAcpMcpServerHttp()])).rejects.toThrow(
        /cli-acp-mcp-tools-list-timeout/,
      );
      expect(silentPrompt).not.toHaveBeenCalled();
      expect(timeoutProbe).toHaveBeenCalledTimes(2);
      expect(Date.now() - silentStart).toBeLessThan(2_000);
    } finally {
      silentTurn.close();
      silentWire.connection.close();
    }
  });

  it('detaches old slot abort listener and suppresses onSessionRetireStart during recycle while firing it on real retire', async () => {
    const fxRecycle = await createHttpFixture();
    const abortPendingSpy = vi.fn(() => fxRecycle.endpoint.abortPending());
    const handle1Ctrl = new AbortController();
    const handle2Ctrl = new AbortController();
    const prompt1 = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    const prompt2 = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    let opened = 0;
    let rpcTimer: ReturnType<typeof setTimeout> | undefined;
    let rpcPromise: Promise<unknown> | undefined;
    const fakeRouter = {
      signal: new AbortController().signal,
      initialization: { protocolVersion: 1, agentCapabilities: {} },
      initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
      openSession: vi.fn(
        async (spec: { onRetireStart?: (reason?: unknown) => void | Promise<void> }) => {
          opened += 1;
          if (opened === 1) {
            return {
              sessionId: 'sess-1',
              signal: handle1Ctrl.signal,
              slashCommands: new Set<string>(),
              selectModel: vi.fn(async () => ({})),
              prompt: prompt1,
              cancel: vi.fn(async () => {}),
              rebindCallbacks: vi.fn(),
              retire: vi.fn(async (reason?: unknown) => {
                await spec.onRetireStart?.(reason);
                handle1Ctrl.abort(new Error('retired-stale-slot'));
              }),
            };
          }
          rpcTimer = setTimeout(() => {
            rpcPromise = fxRecycle.rpc('tools/list').catch(() => undefined);
          }, 10);
          return {
            sessionId: 'sess-2',
            signal: handle2Ctrl.signal,
            slashCommands: new Set<string>(),
            selectModel: vi.fn(async () => ({})),
            prompt: prompt2,
            cancel: vi.fn(async () => {}),
            rebindCallbacks: vi.fn(),
            retire: vi.fn(async (reason?: unknown) => {
              await spec.onRetireStart?.(reason);
            }),
          };
        },
      ),
    };
    const routerTurn = createAntigravityAcpTurn({
      router: fakeRouter as never,
      onSessionRetireStart: () => abortPendingSpy(),
      input: acpInput({
        mode: 'closure-tools',
        tools: [
          {
            id: 'read_chapters',
            description: 'Read chapter content',
            parametersJson: sampleFace[0]!.inputSchema,
          },
        ],
      }),
      callbacks: {
        onDelta: () => {},
        onUsage: () => {},
        onVisibleRound: () => {},
        onAssistant: async () => [],
      },
      assertCurrent: async () => {},
      mcpReadiness: fxRecycle.endpoint,
      // Give attempt 2's localhost HTTP `tools/list` fetch ample headroom on busy 4-vCPU CI runners.
      coldMcpToolsListWaitMs: process.env.CI ? 500 : 100,
    });
    try {
      await expect(
        routerTurn.run([fxRecycle.endpoint.toAcpMcpServerHttp()]),
      ).resolves.toBeDefined();
      expect(fakeRouter.openSession).toHaveBeenCalledTimes(2);
      expect(fxRecycle.endpoint.toolsListServedCount).toBe(1);
      expect(prompt1).not.toHaveBeenCalled();
      expect(prompt2).toHaveBeenCalledTimes(1);
      // Fired once for real turn-end retire on attempt 2, never during attempt 1 recycle.
      expect(abortPendingSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (rpcTimer !== undefined) clearTimeout(rpcTimer);
      routerTurn.close();
      await rpcPromise;
    }
  });
});
