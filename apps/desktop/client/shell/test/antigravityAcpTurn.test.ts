import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  methods,
  RequestError,
  type McpServerStdio,
  type NewSessionRequest,
  type PromptRequest,
} from '@agentclientprotocol/sdk';
import { agent as unstableAgent } from '@agentclientprotocol/sdk/unstable';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ProtocolCapabilityError } from '@closure/model-protocols';
import type { CliAssistantBatch, CliTurnCallbacks, CliTurnInput } from '@closure/shared-contracts';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { nativeAgySegments } from '../../../../../packages/model-protocols/src/antigravityCli/nativeProtocol';
import { AntigravityAcpConnectionRouter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpClient';
import { extractSafeCliErrorInfo } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiagnostics';
import { createAntigravityAcpMcpHttp } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpHttp';
import {
  ACP_MAX_TEXT_BLOCK_BYTES,
  ACP_TERMINAL_TOOL_ACK_TEXT,
  AntigravityAcpSilentError,
  AntigravityAcpTerminalParkTimeoutError,
  createAntigravityAcpTurn,
  QUALIFIED_INPUT_TRANSFER_BYTES,
  readCommittedAcpTerminalReplies,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { SLASH_DEFUSE_MARKER } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpOutputFilter';
import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import { resolvePostReasoningIdleTimeoutMs } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTimeoutPolicy';
import { acpAgent, acpInput, acpMemoryWire, deferred } from './antigravityAcpFixture';

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('legacy tool executor must never run');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('unexpected model dispatch');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected model dispatch');
  },
}));

function callbacks(overrides: Partial<CliTurnCallbacks> = {}): CliTurnCallbacks {
  return {
    onDelta: vi.fn(),
    onUsage: vi.fn(),
    onVisibleRound: vi.fn(),
    onAssistant: vi.fn(async () => {
      throw new Error('unexpected host callback');
    }),
    ...overrides,
  };
}
const tool = {
  id: 'qualification_echo',
  description: 'Synthetic echo only',
  parametersJson: { type: 'object', properties: { marker: { type: 'string' } } },
};

describe('unregistered ACP turn spike', () => {
  it.each(['reported-current', 'config-family-effort', 'legacy-ack', 'public-exact'] as const)(
    'selects before inference with automatic thinking and reports only genuine identity: %s',
    async (mode) => {
      const requested =
        mode === 'legacy-ack' || mode === 'config-family-effort'
          ? 'gemini-4-argon-high'
          : 'gemini-4-argon-medium';
      let newRequest: NewSessionRequest | undefined,
        selected = mode === 'reported-current';
      const methodsSeen: string[] = [];
      const configOptions = [
        {
          id: 'model',
          name: 'Model',
          type: 'select' as const,
          currentValue: mode === 'public-exact' ? requested : 'gemini-4-argon',
          options: [
            { value: mode === 'public-exact' ? requested : 'gemini-4-argon', name: 'Model' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking',
          type: 'select' as const,
          currentValue: 'medium',
          options: ['medium', 'high'].map((value) => ({ value, name: value })),
        },
      ];
      const app = acpAgent(
        async () => {
          expect(selected).toBe(true);
          methodsSeen.push('prompt');
          return { stopReason: 'end_turn' };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.3' },
          }),
          newSession: ({ params }) => {
            newRequest = params;
            return {
              sessionId: 'synthetic-session',
              configOptions,
              models: {
                currentModelId: 'gemini-4-argon-medium',
                availableModels: ['gemini-4-argon-medium', 'gemini-4-argon-high'].map(
                  (modelId) => ({ modelId }),
                ),
              },
            };
          },
        },
      )
        .onRequest(
          'session/set_model',
          z.object({ sessionId: z.string(), modelId: z.string() }),
          async ({ params, client }) => {
            expect(mode).toBe('legacy-ack');
            expect(params).toEqual({ sessionId: 'synthetic-session', modelId: requested });
            await client.notify(methods.client.session.update, {
              sessionId: 'synthetic-session',
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: configOptions.map((option) =>
                  option.id === 'thought_level' ? { ...option, currentValue: 'high' } : option,
                ),
              },
            });
            selected = true;
            methodsSeen.push('set_model');
            return {};
          },
        )
        .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
          if (mode === 'legacy-ack')
            throw RequestError.methodNotFound(methods.agent.session.setConfigOption);
          expect(mode === 'public-exact' || mode === 'config-family-effort').toBe(true);
          selected = true;
          methodsSeen.push('set_config_option');
          return {
            configOptions: configOptions.map((option) =>
              option.id === params.configId
                ? { ...option, currentValue: String(params.value) }
                : option,
            ),
          };
        });
      const wire = acpMemoryWire(app),
        cb = callbacks({ onModelIdentity: vi.fn() });
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput({
          modelId: requested,
          thinking: { level: 'auto' },
          generation: { thinking: { level: 'auto' } },
        }),
        callbacks: cb,
        assertCurrent: async () => {},
        selectModel: true,
      });
      try {
        await expect(turn.run()).resolves.toMatchObject({ usageComplete: false });
        expect(newRequest).toEqual({
          cwd: process.cwd(),
          mcpServers: [],
          _meta: { disableBuiltInTools: true, antigravity: { forceAllToolsEager: true } },
        });
        expect(methodsSeen).toEqual(
          mode === 'reported-current'
            ? ['prompt']
            : [mode === 'legacy-ack' ? 'set_model' : 'set_config_option', 'prompt'],
        );
        if (mode === 'legacy-ack' || mode === 'config-family-effort')
          expect(cb.onModelIdentity).not.toHaveBeenCalled();
        else
          expect(cb.onModelIdentity).toHaveBeenCalledExactlyOnceWith(
            { requestedModelId: requested, reportedModelId: requested },
            'request-1:acp:model',
          );
      } finally {
        turn.close();
        wire.connection.close();
      }
    },
  );

  it('refuses an oversized aggregate rendered transfer across individually small blocks before any provider work', async () => {
    const initialized = vi.fn(() => ({ protocolVersion: 1 }));
    const newSession = vi.fn(() => ({ sessionId: 'synthetic-session' }));
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    const wire = acpMemoryWire(acpAgent(prompt, { initialize: initialized, newSession }));
    const perBlock = Math.ceil(QUALIFIED_INPUT_TRANSFER_BYTES / 3);
    const input = acpInput({
      system: 'S'.repeat(perBlock),
      messages: [
        { role: 'assistant', content: 'H'.repeat(perBlock) },
        { role: 'user', content: 'C'.repeat(perBlock) },
      ],
    });
    const segments = nativeAgySegments(input.system, input.messages, false, undefined, {
      closureTools: false,
    });
    const bytes = segments.reduce(
      (total, segment) => total + Buffer.byteLength(segment, 'utf8'),
      0,
    );
    expect(
      segments.every(
        (segment) => Buffer.byteLength(segment, 'utf8') < QUALIFIED_INPUT_TRANSFER_BYTES,
      ),
    ).toBe(true);
    expect(bytes).toBeGreaterThan(QUALIFIED_INPUT_TRANSFER_BYTES); // The rendered envelope also counts.
    const cb = callbacks(),
      assertCurrent = vi.fn(async () => {});
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input,
      callbacks: cb,
      assertCurrent,
    });
    try {
      await expect.soft(turn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpInputTransferError',
        code: 'cli-acp-input-transfer-unqualified',
        message: 'cli-acp-input-transfer-unqualified',
        inputBytes: bytes,
      });
      expect.soft(initialized).not.toHaveBeenCalled();
      expect.soft(newSession).not.toHaveBeenCalled();
      expect.soft(prompt).not.toHaveBeenCalled();
      expect.soft(assertCurrent).not.toHaveBeenCalled();
      expect.soft(cb.onVisibleRound).not.toHaveBeenCalled();
      expect.soft(cb.onAssistant).not.toHaveBeenCalled();
      expect.soft(cb.onDelta).not.toHaveBeenCalled();
      expect.soft(cb.onUsage).not.toHaveBeenCalled();
    } finally {
      turn.close();
      wire.connection.close();
    }
  });

  it.each([QUALIFIED_INPUT_TRANSFER_BYTES, QUALIFIED_INPUT_TRANSFER_BYTES + 1])(
    'checks rendered UTF-8 transfer bytes at %i with the structured envelope',
    async (targetBytes) => {
      const cjkCount = Math.floor(QUALIFIED_INPUT_TRANSFER_BYTES / 3) - 1000;
      const cjkPrefix = '界'.repeat(cjkCount);
      let input = acpInput({
        messages: [{ role: 'user', content: cjkPrefix }],
        thinking: { level: 'auto' },
        generation: {
          thinking: { level: 'auto' },
          outputSchema: {
            type: 'object',
            properties: { answer: { type: 'string' } },
            required: ['answer'],
            additionalProperties: false,
          },
        },
      });
      const initialBytes = nativeAgySegments(input.system, input.messages, true, undefined, {
        closureTools: false,
      }).reduce((total, segment) => total + Buffer.byteLength(segment, 'utf8'), 0);
      input = {
        ...input,
        messages: [{ role: 'user', content: cjkPrefix + 'x'.repeat(targetBytes - initialBytes) }],
      };
      const segments = nativeAgySegments(input.system, input.messages, true, undefined, {
        closureTools: false,
      });
      expect(
        segments.reduce((total, segment) => total + Buffer.byteLength(segment, 'utf8'), 0),
      ).toBe(targetBytes);
      expect(segments.join('').length).toBeLessThan(QUALIFIED_INPUT_TRANSFER_BYTES);
      let observed: PromptRequest | undefined,
        released = false;
      const initialized = vi.fn(() => ({ protocolVersion: 1 }));
      const newSession = vi.fn(() => ({ sessionId: 'synthetic-session' }));
      const prompt = vi.fn<Parameters<typeof acpAgent>[0]>(async ({ params }) => {
        observed = params;
        await turn.nativeDispatch('finish-transfer', 'finish', {
          closureResult: { answer: '结构化结果' },
        });
        released = true;
        return { stopReason: 'end_turn' };
      });
      const wire = acpMemoryWire(acpAgent(prompt, { initialize: initialized, newSession })),
        cb = callbacks();
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input,
        callbacks: cb,
        assertCurrent: async () => {},
        profileMcp: true,
      });
      try {
        if (targetBytes === QUALIFIED_INPUT_TRANSFER_BYTES) {
          expect(await turn.run()).toMatchObject({
            text: '{"answer":"结构化结果"}',
            usageComplete: false,
          });
          const promptBlocks = observed?.prompt ?? [];
          expect(promptBlocks.length).toBeGreaterThan(segments.length);
          for (const block of promptBlocks) {
            expect(block.type).toBe('text');
            if (block.type === 'text') {
              expect(Buffer.byteLength(block.text, 'utf8')).toBeLessThanOrEqual(
                ACP_MAX_TEXT_BLOCK_BYTES,
              );
            }
          }
          expect(
            promptBlocks.map((block) => (block.type === 'text' ? block.text : '')).join(''),
          ).toBe(segments.join(''));
          expect(cb.onVisibleRound).toHaveBeenCalledTimes(1);
          expect(cb.onDelta).toHaveBeenCalledExactlyOnceWith('text', '{"answer":"结构化结果"}');
          expect(cb.onAssistant).not.toHaveBeenCalled();
          expect(released).toBe(false);
        } else {
          await expect.soft(turn.run()).rejects.toMatchObject({
            name: 'AntigravityAcpInputTransferError',
            code: 'cli-acp-input-transfer-unqualified',
            inputBytes: targetBytes,
          });
          expect.soft(initialized).not.toHaveBeenCalled();
          expect.soft(newSession).not.toHaveBeenCalled();
          expect.soft(prompt).not.toHaveBeenCalled();
          expect.soft(cb.onVisibleRound).not.toHaveBeenCalled();
          expect.soft(cb.onAssistant).not.toHaveBeenCalled();
          expect.soft(cb.onDelta).not.toHaveBeenCalled();
        }
      } finally {
        turn.close();
        wire.connection.close();
      }
    },
  );

  it('projects all 6 explicit receipt usage fields honestly, omitting nulls and never double-counting or certifying completeness', async () => {
    const app = unstableAgent()
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'synthetic-session' }))
      .onRequest(methods.agent.session.prompt, () => ({
        stopReason: 'end_turn',
        usage: {
          inputTokens: 7554,
          cachedReadTokens: 2155,
          cachedWriteTokens: null,
          outputTokens: 353,
          thoughtTokens: 193,
          totalTokens: 10062,
        },
      }));
    const wire = acpMemoryWire(app),
      cb = callbacks();
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput(),
      callbacks: cb,
      assertCurrent: async () => {},
    });
    try {
      const result = await turn.run();
      expect(result.usage).toEqual({
        promptTokens: 7554,
        completionTokens: 353,
        totalTokens: 10062,
        thinkingTokens: 193,
        cacheReadTokens: 2155,
      });
      expect('cacheWriteTokens' in (result.usage ?? {})).toBe(false);
      expect(result.usageComplete).toBe(false);
      expect(cb.onUsage).not.toHaveBeenCalled(); // Completion carries the one observed receipt.
    } finally {
      turn.close();
      wire.connection.close();
    }

    // All 6 fields present including cachedWriteTokens
    const allSixApp = unstableAgent()
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'synthetic-session' }))
      .onRequest(methods.agent.session.prompt, () => ({
        stopReason: 'end_turn',
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 180,
          thoughtTokens: 20,
          cachedReadTokens: 10,
          cachedWriteTokens: 5,
        },
      }));
    const allSixWire = acpMemoryWire(allSixApp);
    const allSixTurn = createAntigravityAcpTurn({
      streams: allSixWire.streams,
      input: acpInput(),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      const result = await allSixTurn.run();
      expect(result.usage).toEqual({
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 180,
        thinkingTokens: 20,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
      });
      expect(result.usageComplete).toBe(false);
    } finally {
      allSixTurn.close();
      allSixWire.connection.close();
    }

    // Non-safe-integer or negative usage field rejects with cli-acp-usage-invalid
    const invalidApp = unstableAgent()
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'synthetic-session' }))
      .onRequest(methods.agent.session.prompt, () => ({
        stopReason: 'end_turn',
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          thoughtTokens: -1,
        },
      }));
    const invalidWire = acpMemoryWire(invalidApp);
    const invalidTurn = createAntigravityAcpTurn({
      streams: invalidWire.streams,
      input: acpInput(),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      await expect(invalidTurn.run()).rejects.toThrow('cli-acp-usage-invalid');
    } finally {
      invalidTurn.close();
      invalidWire.connection.close();
    }

    // Non-object / array usage payload rejects with cli-acp-usage-invalid
    for (const malformedUsage of [[1, 2], 'not-an-object', 42] as unknown[]) {
      const malformedApp = unstableAgent()
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
        .onRequest(methods.agent.session.new, () => ({ sessionId: 'synthetic-session' }))
        .onRequest(methods.agent.session.prompt, () => ({
          stopReason: 'end_turn',
          usage: malformedUsage as never,
        }));
      const malformedWire = acpMemoryWire(malformedApp);
      const malformedTurn = createAntigravityAcpTurn({
        streams: malformedWire.streams,
        input: acpInput(),
        callbacks: callbacks(),
        assertCurrent: async () => {},
      });
      try {
        await expect(malformedTurn.run()).rejects.toThrow('cli-acp-usage-invalid');
      } finally {
        malformedTurn.close();
        malformedWire.connection.close();
      }
    }
  });

  it('retains the observed receipt when terminal currentness fails', async () => {
    let received = false;
    const app = unstableAgent()
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'synthetic-session' }))
      .onRequest(methods.agent.session.prompt, () => {
        received = true;
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 7554, outputTokens: 353, totalTokens: 10062 },
        };
      });
    const wire = acpMemoryWire(app),
      cb = callbacks();
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput(),
      callbacks: cb,
      assertCurrent: async () => {
        if (received) throw new Error('synthetic-terminal-source-stale');
      },
    });
    try {
      await expect(turn.run()).rejects.toThrow('synthetic-terminal-source-stale');
      expect(cb.onUsage).toHaveBeenCalledExactlyOnceWith(
        { promptTokens: 7554, completionTokens: 353, totalTokens: 10062 },
        'request-1:acp:interrupted',
      );
    } finally {
      turn.close();
      wire.connection.close();
    }
  });

  it('maps text/reasoning and exact native history, keeping occupancy out of cumulative usage', async () => {
    let prompt: PromptRequest | undefined;
    const wire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        prompt = params;
        await client.notify(methods.client.session.update, {
          sessionId: 'foreign',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'FOREIGN' },
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考' } },
        });
        for (const used of [30, 100])
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'usage_update', used, size: 1000 },
          });
        for (const text of ['中文', '答复'])
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          });
        return { stopReason: 'end_turn' };
      }),
      true,
    );
    const input = acpInput({
      messages: [
        { role: 'user', content: 'Previous request' },
        {
          role: 'assistant',
          content: 'Previous tool',
          toolCalls: [{ id: 'old-call', name: tool.id, arguments: '{"marker":"old"}' }],
        },
        {
          role: 'tool',
          toolCallId: 'old-call',
          content: 'denied',
          isError: true,
          metadata: { authorDecision: 'reject' },
        },
        { role: 'user', content: 'Current request' },
      ],
    });
    const cb = callbacks();
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input,
      callbacks: cb,
      assertCurrent: async () => {},
    });
    try {
      const result = await turn.run();
      expect(result).toMatchObject({ text: '中文答复', usageComplete: false });
      expect(result.usage).toBeUndefined();
      expect(cb.onUsage).not.toHaveBeenCalled();
      expect(cb.onVisibleRound).toHaveBeenCalledExactlyOnceWith('request-1:acp:round:0');
      expect(vi.mocked(cb.onDelta).mock.calls).toEqual([
        ['reasoning', '思考'],
        ['text', '中文'],
        ['text', '答复'],
      ]);
      expect(cb.onAssistant).not.toHaveBeenCalled();
      expect(prompt?.prompt).toHaveLength(3);
      const segments = prompt!.prompt.map((part) => (part.type === 'text' ? part.text : ''));
      expect(segments[0]).toContain(input.system);
      expect(segments[1]).toBe(
        `Closure committed native history (JSON):\n${JSON.stringify(input.messages.slice(0, -1))}`,
      );
      expect(segments[2]).toBe(
        `Closure current user request (JSON):\n${JSON.stringify(input.messages.at(-1))}`,
      );
      expect(segments[1]).not.toContain('Current request');
    } finally {
      turn.close();
      wire.connection.close();
    }
  });

  it.each(['provider-compaction', 'occupancy-shrink'] as const)(
    'refuses %s without accepting private summary text or treating occupancy as usage',
    async (boundary) => {
      const app = unstableAgent()
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
        .onRequest(methods.agent.session.new, () => ({ sessionId: 'synthetic-session' }))
        .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
          if (boundary === 'provider-compaction')
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'compaction_update',
                compactionId: 'synthetic-compaction',
                status: 'completed',
                summary: [{ type: 'text', text: 'PRIVATE_PROVIDER_SUMMARY' }],
              },
            });
          else
            for (const used of [248461, 12553])
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: 'usage_update', used, size: 256000 },
              });
          return { stopReason: 'end_turn' };
        });
      const wire = acpMemoryWire(app),
        cb = callbacks();
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(),
        callbacks: cb,
        assertCurrent: async () => {},
      });
      try {
        await expect(turn.run()).rejects.toMatchObject({
          name: 'AntigravityAcpContextResetError',
          code: 'cli-acp-native-compaction-required',
          boundary,
        });
        expect(cb.onDelta).not.toHaveBeenCalled();
        expect(cb.onUsage).not.toHaveBeenCalled();
        expect(cb.onAssistant).not.toHaveBeenCalled();
      } finally {
        turn.close();
        wire.connection.close();
      }
    },
  );

  it.each(['max_tokens', 'max_turn_requests', 'refusal', 'cancelled'] as const)(
    'preserves %s as a failed terminal',
    async (stopReason) => {
      const wire = acpMemoryWire(acpAgent(async () => ({ stopReason })));
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(),
        callbacks: callbacks(),
        assertCurrent: async () => {},
      });
      await expect(turn.run()).rejects.toMatchObject({
        stopReason,
        message: `acp-spike-stopped:${stopReason}`,
      });
      wire.connection.close();
    },
  );

  it('retains a provider RPC error and rejects pending prompt work', async () => {
    const wire = acpMemoryWire(
      acpAgent(async () => {
        throw new Error('synthetic-provider-failure');
      }),
    );
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput(),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    await expect(turn.run()).rejects.toThrow();
    wire.connection.close();
  });

  it.each(['cancel', 'eof'] as const)(
    '%s settles a pending host wait without releasing its late reply',
    async (mode) => {
      const entered = deferred<CliAssistantBatch>(),
        host = deferred<readonly { id: string; output: string; isError: boolean }[]>();
      const promptEntered = deferred<void>(),
        agentDone = deferred<void>();
      const controller = new AbortController();
      const wire = acpMemoryWire(
        acpAgent(async () => {
          promptEntered.resolve();
          await agentDone.promise;
          return { stopReason: 'end_turn' };
        }),
      );
      const input = acpInput({ mode: 'closure-tools', tools: [tool], signal: controller.signal });
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input,
        callbacks: callbacks({
          onAssistant: async (batch) => {
            entered.resolve(batch);
            return host.promise;
          },
        }),
        assertCurrent: async () => {},
      });
      const running = turn.run([
        { name: 'synthetic-unspawned-mcp', command: process.execPath, args: [], env: [] },
      ]);
      const runningRejected = expect(running).rejects.toThrow();
      try {
        await promptEntered.promise;
        const reply = turn.nativeDispatch('pipe-id', tool.id, { marker: 'owned' });
        const replyRejected = expect(reply).rejects.toThrow();
        const batch = await entered.promise;
        if (mode === 'cancel')
          controller.abort(new DOMException('Synthetic author stop', 'AbortError'));
        else wire.eof();
        await replyRejected;
        await runningRejected;
        host.resolve([{ id: batch.toolCalls[0].id, output: 'LATE_NOT_RELEASED', isError: false }]);
        await expect(turn.nativeDispatch('late', tool.id, {})).rejects.toThrow();
      } finally {
        turn.close();
        wire.connection.close();
        agentDone.resolve();
      }
    },
  );

  it('requires a controlled MCP attachment and rejects unsupported generation/image controls before initialize', async () => {
    for (const overrides of [
      { mode: 'closure-tools', tools: [tool] },
      { maxOutputTokens: 100 },
      { thinking: { level: 'high' } },
      { generation: { thinking: { level: 'off' } } },
      { generation: { thinking: { level: 'auto', custom: '1024' } } },
      { generation: { thinking: { level: 'auto' }, temperature: 0.5 } },
      { generation: { thinking: { level: 'auto' }, cacheControl: false } },
      { generation: { outputSchema: { type: 'object' } } },
      {
        messages: [
          {
            role: 'user',
            content: 'image',
            parts: [{ type: 'image', data: 'unread', mimeType: 'image/png' }],
          },
        ],
      },
    ] satisfies Partial<CliTurnInput>[]) {
      const initialized = vi.fn();
      const wire = acpMemoryWire(
        acpAgent(async () => ({ stopReason: 'end_turn' }), {
          initialize: () => {
            initialized();
            return { protocolVersion: 1 };
          },
        }),
      );
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(overrides),
        callbacks: callbacks(),
        assertCurrent: async () => {},
      });
      await expect(turn.run()).rejects.toThrow();
      expect(initialized).not.toHaveBeenCalled();
      wire.connection.close();
    }
  });

  it.each(['stale-source', 'wrong-reply-id'] as const)(
    'withholds %s host results and retains the first failure',
    async (mode) => {
      const entered = deferred<void>(),
        done = deferred<void>();
      let current = true;
      const wire = acpMemoryWire(
        acpAgent(async () => {
          entered.resolve();
          await done.promise;
          return { stopReason: 'end_turn' };
        }),
      );
      const cb = callbacks({
        onAssistant: async (batch) => {
          if (mode === 'stale-source') current = false;
          return [
            {
              id: mode === 'wrong-reply-id' ? 'foreign-call' : batch.toolCalls[0].id,
              output: 'WITHHELD',
              isError: false,
            },
          ];
        },
      });
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput({ mode: 'closure-tools', tools: [tool] }),
        callbacks: cb,
        assertCurrent: async () => {
          if (!current) throw new Error('synthetic-source-revoked');
        },
      });
      const running = turn.run([
        { name: 'synthetic-unspawned-mcp', command: process.execPath, args: [], env: [] },
      ]);
      const expected =
        mode === 'stale-source' ? 'synthetic-source-revoked' : 'cli-native-tool-reply-mismatch';
      const rejected = expect(running).rejects.toThrow(expected);
      try {
        await entered.promise;
        await expect(turn.nativeDispatch('owned-id', tool.id, { marker: 'owned' })).rejects.toThrow(
          expected,
        );
        await rejected;
        expect(cb.onVisibleRound).toHaveBeenCalledTimes(1);
      } finally {
        turn.close();
        wire.connection.close();
        done.resolve();
      }
    },
  );

  it('treats deadlineMs and maxVisibleRounds as observational without aborting valid turns, while caller cancel stops initial source wait', async () => {
    // 1. Expired deadlineMs and exceeded maxVisibleRounds do NOT kill valid turns
    const wire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        expect(await turn.nativeDispatch('r1', tool.id, { marker: 'first' })).toEqual({
          ok: true,
          output: 'OK_1',
        });
        expect(await turn.nativeDispatch('r2', tool.id, { marker: 'second' })).toEqual({
          ok: true,
          output: 'OK_2',
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Completed past observational budget.' },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    let callCount = 0;
    const cb = callbacks({
      onAssistant: async (batch) => [
        { id: batch.toolCalls[0].id, output: `OK_${++callCount}`, isError: false },
      ],
    });
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [tool],
        budget: {
          mode: 'cli-observed',
          deadlineMs: Date.now() - 60_000,
          maxVisibleRounds: 1,
          reservationTokens: 1000,
        },
      }),
      callbacks: cb,
      assertCurrent: async () => {},
      profileMcp: true,
    });
    try {
      const result = await turn.run();
      expect(result.text).toBe('Completed past observational budget.');
      // Initial round + 2 tool continuations = 3 observed visible rounds (> maxVisibleRounds: 1)
      expect(cb.onVisibleRound).toHaveBeenCalledTimes(3);
    } finally {
      turn.close();
      wire.connection.close();
    }

    // 2. Explicit caller cancellation during initial source wait still stops before provider initialization
    const entered = deferred<void>(),
      guard = deferred<void>(),
      initialized = vi.fn();
    const cancelController = new AbortController();
    const cancelCause = new DOMException('Author stopped during initial guard', 'AbortError');
    const wire2 = acpMemoryWire(
      acpAgent(async () => ({ stopReason: 'end_turn' }), {
        initialize: () => {
          initialized();
          return { protocolVersion: 1 };
        },
      }),
    );
    const turn2 = createAntigravityAcpTurn({
      streams: wire2.streams,
      input: acpInput({ signal: cancelController.signal }),
      callbacks: callbacks(),
      assertCurrent: async () => {
        entered.resolve();
        await guard.promise;
      },
    });
    const stopped = turn2.run().then(
      () => {
        throw new Error('expected cancel');
      },
      (error) => error,
    );
    try {
      await entered.promise;
      cancelController.abort(cancelCause);
      expect(await stopped).toBe(cancelCause);
      expect(initialized).not.toHaveBeenCalled();
    } finally {
      turn2.close();
      wire2.connection.close();
      guard.resolve();
    }
  });

  it.each(['initialize', 'newSession', 'prompt', 'closeSession'] as const)(
    'preserves the original author AbortError during %s',
    async (phase) => {
      const entered = deferred<void>(),
        released = deferred<void>(),
        cancelled = deferred<void>();
      const controller = new AbortController();
      const cause = new DOMException(`Synthetic author stop during ${phase}`, 'AbortError');
      const pause = async (stage: typeof phase) => {
        if (stage === phase) {
          entered.resolve();
          await released.promise;
        }
      };
      const wire = acpMemoryWire(
        acpAgent(
          async () => {
            await pause('prompt');
            return { stopReason: phase === 'prompt' ? 'cancelled' : 'end_turn' };
          },
          {
            initialize: async () => {
              await pause('initialize');
              return {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { close: {} } },
              };
            },
            newSession: async () => {
              await pause('newSession');
              return { sessionId: 'synthetic-session' };
            },
            closeSession: async () => {
              await pause('closeSession');
              return {};
            },
          },
        ).onNotification(methods.agent.session.cancel, () => {
          cancelled.resolve();
          released.resolve();
        }),
      );
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput({ signal: controller.signal }),
        callbacks: callbacks(),
        assertCurrent: async () => {},
      });
      const stopped = turn.run().then(
        () => {
          throw new Error('Cancelled turn completed');
        },
        (error) => error,
      );
      try {
        await entered.promise;
        controller.abort(cause);
        expect(await stopped).toBe(cause);
        if (phase === 'prompt') await cancelled.promise;
      } finally {
        turn.close();
        wire.connection.close();
        released.resolve();
      }
    },
  );

  it('bounds cancellation cleanup when the real SDK notification write is backpressured', async () => {
    vi.useFakeTimers();
    const entered = deferred<void>(),
      done = deferred<void>(),
      writeBlocked = deferred<void>(),
      unblockWrite = deferred<void>();
    const controller = new AbortController(),
      cause = new DOMException('Synthetic author stop', 'AbortError');
    let block = false,
      settled = false;
    const wire = acpMemoryWire(
      acpAgent(async () => {
        entered.resolve();
        await done.promise;
        return { stopReason: 'end_turn' };
      }),
      false,
      async () => {
        if (block) {
          writeBlocked.resolve();
          await unblockWrite.promise;
        }
      },
    );
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({ signal: controller.signal }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    const stopped = turn.run().then(
      () => {
        throw new Error('Cancelled turn completed');
      },
      (error) => {
        settled = true;
        return error;
      },
    );
    try {
      await entered.promise;
      block = true;
      controller.abort(cause);
      await writeBlocked.promise;
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await stopped).toBe(cause);
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
      turn.close();
      wire.connection.close();
      unblockWrite.resolve();
      done.resolve();
    }
  });

  it('terminates a pending prompt on cached-reply currentness failure without repeating the host effect', async () => {
    vi.useFakeTimers();
    const entered = deferred<void>(),
      done = deferred<void>();
    const cause = new Error('synthetic-replay-source-revoked');
    let revoked = false;
    const wire = acpMemoryWire(
      acpAgent(async () => {
        entered.resolve();
        await done.promise;
        return { stopReason: 'end_turn' };
      }),
    );
    const cb = callbacks({
      onAssistant: vi.fn(async (batch) => [
        { id: batch.toolCalls[0].id, output: 'FIRST_COMMITTED_RESULT', isError: false },
      ]),
    });
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({ mode: 'closure-tools', tools: [tool] }),
      callbacks: cb,
      assertCurrent: async () => {
        if (revoked) throw cause;
      },
    });
    const stopped = turn
      .run([{ name: 'synthetic-unspawned-mcp', command: process.execPath, args: [], env: [] }])
      .then(
        () => {
          throw new Error('Revoked turn completed');
        },
        (error) => error,
      );
    try {
      await entered.promise;
      expect(await turn.nativeDispatch('same-id', tool.id, { marker: 'owned' })).toEqual({
        ok: true,
        output: 'FIRST_COMMITTED_RESULT',
      });
      revoked = true;
      await expect(turn.nativeDispatch('same-id', tool.id, { marker: 'owned' })).rejects.toBe(
        cause,
      );
      expect(await stopped).toBe(cause); // No deadline timer is advanced to settle the prompt.
      expect(cb.onAssistant).toHaveBeenCalledTimes(1);
      expect(cb.onVisibleRound).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      turn.close();
      wire.connection.close();
      done.resolve();
    }
  });

  it('retains text and reasoning streamed during host and post-commit currentness waits for the next segment', async () => {
    const ready = deferred<Parameters<Parameters<typeof acpAgent>[0]>[0]>(),
      done = deferred<void>();
    const hostEntered = deferred<void>(),
      hostRelease = deferred<void>(),
      sourceEntered = deferred<void>(),
      sourceRelease = deferred<void>();
    const beforeChunks = deferred<void>(),
      hostChunks = deferred<void>(),
      sourceChunks = deferred<void>(),
      finalChunk = deferred<void>();
    let holdSource = false;
    const batches: CliAssistantBatch[] = [];
    const wire = acpMemoryWire(
      acpAgent(async (context) => {
        for (const [sessionUpdate, text] of [
          ['agent_message_chunk', 'Before.'],
          ['agent_thought_chunk', 'Before thought.'],
        ] as const) {
          await context.client.notify(methods.client.session.update, {
            sessionId: context.params.sessionId,
            update: { sessionUpdate, content: { type: 'text', text } },
          });
        }
        ready.resolve(context);
        await done.promise;
        return { stopReason: 'end_turn' };
      }),
    );
    const cb = callbacks({
      onDelta: vi.fn((_field, value) => {
        if (value === 'Before thought.') beforeChunks.resolve();
        if (value === 'Host thought.') hostChunks.resolve();
        if (value === 'Source thought.') sourceChunks.resolve();
        if (value === 'Final.') finalChunk.resolve();
      }),
      onAssistant: vi.fn(async (batch) => {
        batches.push(batch);
        if (batches.length === 1) {
          hostEntered.resolve();
          await hostRelease.promise;
        }
        return [{ id: batch.toolCalls[0].id, output: 'COMMITTED', isError: false }];
      }),
    });
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({ mode: 'closure-tools', tools: [tool] }),
      callbacks: cb,
      assertCurrent: async () => {
        if (holdSource) {
          sourceEntered.resolve();
          await sourceRelease.promise;
        }
      },
    });
    const running = turn.run([
      { name: 'synthetic-unspawned-mcp', command: process.execPath, args: [], env: [] },
    ]);
    try {
      const context = await ready.promise;
      await beforeChunks.promise;
      const send = (sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk', text: string) =>
        context.client.notify(methods.client.session.update, {
          sessionId: context.params.sessionId,
          update: { sessionUpdate, content: { type: 'text', text } },
        });
      const first = turn.nativeDispatch('first', tool.id, {});
      await hostEntered.promise;
      await send('agent_message_chunk', 'Host.');
      await send('agent_thought_chunk', 'Host thought.');
      await hostChunks.promise;
      holdSource = true;
      hostRelease.resolve();
      await sourceEntered.promise;
      await send('agent_message_chunk', 'Source.');
      await send('agent_thought_chunk', 'Source thought.');
      await sourceChunks.promise;
      holdSource = false;
      sourceRelease.resolve();
      await first;
      await turn.nativeDispatch('second', tool.id, {});
      await send('agent_message_chunk', 'Final.');
      await finalChunk.promise;
      done.resolve();
      const result = await running;
      expect(batches.map((batch) => ({ text: batch.text, reasoning: batch.reasoning }))).toEqual([
        { text: 'Before.', reasoning: 'Before thought.' },
        { text: 'Host.Source.', reasoning: 'Host thought.Source thought.' },
      ]);
      expect(result.text).toBe('Final.');
      const deltas = vi.mocked(cb.onDelta).mock.calls;
      expect(
        deltas
          .filter(([field]) => field === 'text')
          .map(([, value]) => value)
          .join(''),
      ).toBe(batches.map((batch) => batch.text).join('') + result.text);
      expect(
        deltas
          .filter(([field]) => field === 'reasoning')
          .map(([, value]) => value)
          .join(''),
      ).toBe(batches.map((batch) => batch.reasoning).join(''));
    } finally {
      turn.close();
      wire.connection.close();
      hostRelease.resolve();
      sourceRelease.resolve();
      done.resolve();
    }
  });

  it('uses the existing MCP resource/Registry pipe and releases exact host output only after the guarded callback', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'closure-acp-spike-'));
    const registry = createAgyBridgeRegistry({ warn: () => {} });
    const hostEntered = deferred<CliAssistantBatch>();
    const hostResult = deferred<readonly { id: string; output: string; isError: boolean }[]>();
    let committed = false,
      mcpReply: unknown;
    let mcp: Client | undefined, mcpTransport: StdioClientTransport | undefined;
    const batches: CliAssistantBatch[] = [];
    const sessionId = 'synthetic-acp-owned-mcp';
    const face = [
      { name: tool.id, description: tool.description, inputSchema: tool.parametersJson },
    ];
    registry.openSession({ sessionId, projectDir: root, permissionMode: 'auto', face });
    const record = registry.getSession(sessionId)!;
    const toolsPath = path.join(root, 'tools.json');
    await writeFile(toolsPath, JSON.stringify(face));
    const server: McpServerStdio = {
      name: 'novel-writing',
      command: process.execPath,
      args: [
        path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          '../resources/agy-bridge/mcpServer.mjs',
        ),
      ],
      env: Object.entries({
        CLOSURE_BRIDGE_PIPE: record.pipeName,
        CLOSURE_BRIDGE_TOKEN: record.token,
        CLOSURE_BRIDGE_TOOLS_JSON: toolsPath,
        CLOSURE_BRIDGE_NATIVE_ONLY: '1',
        HOME: root,
        USERPROFILE: root,
        ELECTRON_RUN_AS_NODE: '1',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      }).map(([name, value]) => ({ name, value })),
    };
    let newRequest: NewSessionRequest | undefined;
    const app = acpAgent(
      async ({ params, client }) => {
        // A deceptive display title grants no tool execution.
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'display-only',
            title: tool.id,
            status: 'in_progress',
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Before tool.' },
          },
        });
        mcpReply = await mcp!.callTool({ name: tool.id, arguments: { marker: 'owned' } });
        expect(committed).toBe(true);
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'After tool.' },
          },
        });
        return { stopReason: 'end_turn' };
      },
      {
        newSession: async ({ params }) => {
          newRequest = params;
          const config = params.mcpServers[0] as McpServerStdio;
          mcp = new Client({ name: 'synthetic-acp-agent-mcp', version: '1.0.0' });
          mcpTransport = new StdioClientTransport({
            command: config.command,
            args: config.args,
            env: Object.fromEntries(config.env.map((entry) => [entry.name, entry.value])),
            stderr: 'pipe',
          });
          await mcp.connect(mcpTransport);
          return { sessionId: 'synthetic-session' };
        },
      },
    );
    const wire = acpMemoryWire(app);
    const cb = callbacks({
      onAssistant: async (batch) => {
        batches.push(batch);
        hostEntered.resolve(batch);
        return hostResult.promise;
      },
    });
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({
        projectPath: root,
        mode: 'closure-tools',
        tools: [tool],
        thinking: { level: 'auto' },
        generation: { thinking: { level: 'auto' } },
      }),
      callbacks: cb,
      assertCurrent: async () => {},
    });
    record.nativeOnly = true;
    record.nativeDispatch = turn.nativeDispatch;
    try {
      const running = turn.run([server]);
      const batch = await Promise.race([
        hostEntered.promise,
        running.then(() => {
          throw new Error('agent ended before MCP host callback');
        }),
      ]);
      expect(batch.toolCalls).toEqual([
        { id: 'request-1:acp:tool:1', name: tool.id, arguments: { marker: 'owned' } },
      ]);
      expect(batch.text).toBe('Before tool.');
      expect(record.callRecords).toHaveLength(0);
      expect(mcpReply).toBeUndefined();
      expect(batches).toHaveLength(1);
      committed = true;
      hostResult.resolve([
        { id: batch.toolCalls[0].id, output: 'HOST_COMMITTED_OUTPUT', isError: false },
      ]);
      expect(await running).toMatchObject({ text: 'After tool.', usageComplete: false });
      expect(mcpReply).toMatchObject({
        content: [{ type: 'text', text: 'HOST_COMMITTED_OUTPUT' }],
      });
      expect(newRequest?.mcpServers).toEqual([server]);
      expect(vi.mocked(cb.onVisibleRound).mock.calls.map(([id]) => id)).toEqual([
        'request-1:acp:round:0',
        'request-1:acp:round:1',
      ]);
      expect(cb.onUsage).not.toHaveBeenCalled();
    } finally {
      record.nativeDispatch = undefined;
      turn.close();
      wire.connection.close();
      await mcp?.close();
      await mcpTransport?.close();
      registry.disposeAll();
      const canonical = await realpath(root);
      expect(path.basename(canonical)).toMatch(/^closure-acp-spike-/);
      expect(path.dirname(canonical).toLowerCase()).toBe(
        (await realpath(os.tmpdir())).toLowerCase(),
      );
      await rm(canonical, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('rejects agy agent executor crash frames (including leading newline) instead of committing them as assistant replies', async () => {
    const crashText =
      '\n⚠ agent executor error: building toolbox: tool "mcp_novel-writing_atlas_sync_propose" advertises an invalid parameter schema: json-pointer in "schema://tool-parameters.json#/definitions/__schema3" not found\n';
    const wire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: crashText },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    const cb = callbacks();
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput(),
      callbacks: cb,
      assertCurrent: async () => {},
    });
    try {
      await expect(turn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpExecutorError',
        code: 'cli-acp-agent-executor-error',
        stage: 'building-toolbox',
        message: 'cli-acp-agent-executor-error:building-toolbox',
      });
      expect(cb.onDelta).not.toHaveBeenCalled();
    } finally {
      turn.close();
      wire.connection.close();
    }
  });

  it('rejects chunk-split executor crash frames while preserving normal replies that begin with ⚠ or quote the error mid-sentence', async () => {
    const splitWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        for (const text of ['\n', '⚠ ', 'agent executor ', 'error: ', 'mcp server disconnected']) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          });
        }
        return { stopReason: 'end_turn' };
      }),
    );
    const splitCb = callbacks();
    const splitTurn = createAntigravityAcpTurn({
      streams: splitWire.streams,
      input: acpInput(),
      callbacks: splitCb,
      assertCurrent: async () => {},
    });
    try {
      await expect(splitTurn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpExecutorError',
        code: 'cli-acp-agent-executor-error',
        stage: 'mcp-toolbox',
      });
      expect(splitCb.onDelta).not.toHaveBeenCalled();
    } finally {
      splitTurn.close();
      splitWire.connection.close();
    }

    const normalWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        for (const text of ['⚠', ' 提示：这是正常正文，提及 ⚠ agent executor error: 含义。']) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          });
        }
        return { stopReason: 'end_turn' };
      }),
    );
    const normalCb = callbacks();
    const normalTurn = createAntigravityAcpTurn({
      streams: normalWire.streams,
      input: acpInput(),
      callbacks: normalCb,
      assertCurrent: async () => {},
    });
    try {
      const completion = await normalTurn.run();
      expect(completion.text).toBe('⚠ 提示：这是正常正文，提及 ⚠ agent executor error: 含义。');
      expect(vi.mocked(normalCb.onDelta).mock.calls).toEqual([
        ['text', '⚠'],
        ['text', ' 提示：这是正常正文，提及 ⚠ agent executor error: 含义。'],
      ]);
    } finally {
      normalTurn.close();
      normalWire.connection.close();
    }
  });

  it('flushes ultra-short prefix-matching replies (such as a bare "⚠") on turn completion instead of dropping them', async () => {
    const shortWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠' } },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    const shortCb = callbacks();
    const shortTurn = createAntigravityAcpTurn({
      streams: shortWire.streams,
      input: acpInput(),
      callbacks: shortCb,
      assertCurrent: async () => {},
    });
    try {
      const completion = await shortTurn.run();
      expect(completion.text).toBe('⚠');
      expect(vi.mocked(shortCb.onDelta).mock.calls).toEqual([['text', '⚠']]);
    } finally {
      shortTurn.close();
      shortWire.connection.close();
    }
  });

  it('strips retry noise in stream and fails thinking-only or invalid-output-only degenerated empty turns', async () => {
    // 1. Retry noise stripped while clean prose is delivered
    const retryWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        for (const text of [
          '\n⚠ API error (attempt 1): 503 temporary\n',
          '⚠ Your previous response was cut off because it exceeded the output token limit.\nPlease continue.\nRetries remaining: 2.\n',
          '干净的正文结果',
        ]) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          });
        }
        return { stopReason: 'end_turn' };
      }),
    );
    const retryCb = callbacks();
    const retryTurn = createAntigravityAcpTurn({
      streams: retryWire.streams,
      input: acpInput(),
      callbacks: retryCb,
      assertCurrent: async () => {},
    });
    try {
      const res = await retryTurn.run();
      expect(res.text).toBe('干净的正文结果');
      expect(vi.mocked(retryCb.onDelta).mock.calls).toEqual([['text', '干净的正文结果']]);
    } finally {
      retryTurn.close();
      retryWire.connection.close();
    }

    // 2. Thinking-only empty turn fails with cli-acp-empty-degenerated-turn
    const thoughtOnlyWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '内部思考但未输出正文' },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    const thoughtOnlyTurn = createAntigravityAcpTurn({
      streams: thoughtOnlyWire.streams,
      input: acpInput(),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      await expect(thoughtOnlyTurn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpSilentError',
        code: 'cli-acp-empty-degenerated-turn',
        failureKind: 'acp-executor',
      });
    } finally {
      thoughtOnlyTurn.close();
      thoughtOnlyWire.connection.close();
    }

    // 3. Invalid-output-only empty turn fails with cli-acp-empty-degenerated-turn
    const invalidOnlyWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠ Model produced invalid output.\n' },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    const invalidOnlyTurn = createAntigravityAcpTurn({
      streams: invalidOnlyWire.streams,
      input: acpInput(),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      await expect(invalidOnlyTurn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpSilentError',
        code: 'cli-acp-empty-degenerated-turn',
        failureKind: 'acp-executor',
      });
    } finally {
      invalidOnlyTurn.close();
      invalidOnlyWire.connection.close();
    }

    // 4. Fatal silent error mid-stream aborts turn cleanly without passing to onDelta
    const quotaWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\n⚠ Individual quota reached for user@example.com. Resets in 1h18m40s.\n',
            },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    const quotaCb = callbacks();
    const quotaTurn = createAntigravityAcpTurn({
      streams: quotaWire.streams,
      input: acpInput(),
      callbacks: quotaCb,
      assertCurrent: async () => {},
    });
    try {
      await expect(quotaTurn.run()).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof AntigravityAcpSilentError &&
          error.code === 'cli-acp-quota-reached' &&
          error.failureKind === 'rate-limit' &&
          error.retryable === false &&
          error.resetAfter === '1h18m40s' &&
          !error.message.includes('user@example.com'),
      );
      expect(quotaCb.onDelta).not.toHaveBeenCalled();
    } finally {
      quotaTurn.close();
      quotaWire.connection.close();
    }
  });

  it('defuses default and dynamic slash commands in outgoing promptBlocks and restores them in incoming MCP tool args', async () => {
    let observedPrompt: PromptRequest | undefined;
    const batches: CliAssistantBatch[] = [];
    const wire = acpMemoryWire(
      acpAgent(
        async ({ params, client }) => {
          observedPrompt = params;
          await turn.nativeDispatch('slash-tool-1', tool.id, {
            marker: `run /${SLASH_DEFUSE_MARKER}plan and /${SLASH_DEFUSE_MARKER}custom-cmd and /path/to/learn`,
          });
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Done.' },
            },
          });
          return { stopReason: 'end_turn' };
        },
        {
          newSession: async ({ client }) => {
            await client.notify(methods.client.session.update, {
              sessionId: 'synthetic-session',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'custom-cmd', description: 'Dynamic slash command' }],
              },
            });
            return { sessionId: 'synthetic-session' };
          },
        },
      ),
    );
    const cb = callbacks({
      onAssistant: async (batch) => {
        batches.push(batch);
        return [{ id: batch.toolCalls[0].id, output: 'OK', isError: false }];
      },
    });
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [tool],
        system: 'Use /plan carefully, keep https://example.com/learn and /path/to/learn untouched.',
        messages: [
          {
            role: 'user',
            content: 'Please discuss /custom-cmd and /grill-me but not /Learn or /learn.',
          },
        ],
      }),
      callbacks: cb,
      assertCurrent: async () => {},
      profileMcp: true,
    });
    try {
      const result = await turn.run();
      expect(result.text).toBe('Done.');
      const texts = (observedPrompt?.prompt ?? []).map((block) =>
        block.type === 'text' ? block.text : '',
      );
      expect(texts[0]).toContain(`/${SLASH_DEFUSE_MARKER}plan`);
      expect(texts[0]).toContain('https://example.com/learn');
      expect(texts[0]).toContain('/path/to/learn');
      expect(texts[2]).toContain(`/${SLASH_DEFUSE_MARKER}custom-cmd`);
      expect(texts[2]).toContain(`/${SLASH_DEFUSE_MARKER}grill-me`);
      expect(texts[2]).toContain('/Learn');
      expect(texts[2]).toContain('/learn.');
      // Incoming MCP tool arguments have U+2060 cleanly stripped
      expect(batches).toHaveLength(1);
      expect(batches[0]!.toolCalls[0]!.arguments).toEqual({
        marker: 'run /plan and /custom-cmd and /path/to/learn',
      });
    } finally {
      turn.close();
      wire.connection.close();
    }
  });

  it('serializes parallel MCP tool calls in FIFO order, deduplicates in-flight same-id calls, and grants concurrent allow_once permissions', async () => {
    const toolB = {
      id: 'qualification_beta',
      description: 'Second tool',
      parametersJson: { type: 'object', properties: { n: { type: 'number' } } },
    };
    const order: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const t1Entered = deferred<void>();
    const t1Release = deferred<void>();
    const permOutcomes: unknown[] = [];

    const app = acpAgent(async ({ params, client }) => {
      // Request concurrent permissions while tools are queued/running
      const [p1, p2] = await Promise.all([
        client.request(methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc-1', title: `mcp_novel-writing_${tool.id}`, kind: 'other' },
          options: [{ optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' }],
        }),
        client.request(methods.client.session.requestPermission, {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc-2', title: `mcp_novel-writing_${toolB.id}`, kind: 'other' },
          options: [{ optionId: 'allow-2', name: 'Allow once', kind: 'allow_once' }],
        }),
      ]);
      permOutcomes.push(p1.outcome, p2.outcome);

      // Fire 3 parallel dispatches + 1 duplicate in-flight id
      const d1 = turn.nativeDispatch('call-1', tool.id, { marker: 'first' });
      const d1Dup = turn.nativeDispatch('call-1', tool.id, { marker: 'first' });
      const d2 = turn.nativeDispatch('call-2', toolB.id, { n: 2 });
      const d3 = turn.nativeDispatch('call-3', tool.id, { marker: 'third' });

      await t1Entered.promise;
      // Permission for another whitelisted tool remains granted even while call-1 is executing
      const p3 = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'tc-3', title: `mcp_novel-writing_${tool.id}`, kind: 'other' },
        options: [{ optionId: 'allow-3', name: 'Allow once', kind: 'allow_once' }],
      });
      permOutcomes.push(p3.outcome);
      t1Release.resolve();

      const [r1, r1Dup, r2, r3] = await Promise.all([d1, d1Dup, d2, d3]);
      expect(r1).toEqual({ ok: true, output: 'OUT:call-1' });
      expect(r1Dup).toEqual({ ok: true, output: 'OUT:call-1' });
      expect(r2).toEqual({ ok: true, output: 'OUT:call-2' });
      expect(r3).toEqual({ ok: true, output: 'OUT:call-3' });

      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'All parallel tools done.' },
        },
      });
      return { stopReason: 'end_turn' };
    });

    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    const cb = callbacks({
      onAssistant: vi.fn(async (batch) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const call = batch.toolCalls[0]!;
        const suffix = call.id.split(':').at(-1)!;
        order.push(`start:${suffix}`);
        try {
          if (suffix === 'call-1') {
            t1Entered.resolve();
            await t1Release.promise;
          }
          order.push(`end:${suffix}`);
          return [{ id: call.id, output: `OUT:${suffix}`, isError: false }];
        } finally {
          inFlight--;
        }
      }),
    });
    const turn = createAntigravityAcpTurn({
      router,
      expectedMcpServerName: 'novel-writing',
      input: acpInput({ mode: 'closure-tools', tools: [tool, toolB] }),
      callbacks: cb,
      assertCurrent: async () => {},
      profileMcp: true,
    });
    try {
      const result = await turn.run();
      expect(result.text).toBe('All parallel tools done.');
      expect(maxInFlight).toBe(1);
      expect(order).toEqual([
        'start:call-1',
        'end:call-1',
        'start:call-2',
        'end:call-2',
        'start:call-3',
        'end:call-3',
      ]);
      expect(permOutcomes).toEqual([
        { outcome: 'selected', optionId: 'allow-1' },
        { outcome: 'selected', optionId: 'allow-2' },
        { outcome: 'selected', optionId: 'allow-3' },
      ]);
      expect(cb.onAssistant).toHaveBeenCalledTimes(3);
    } finally {
      turn.close();
      router.close();
      wire.connection.close();
      t1Release.resolve();
    }
  });

  it('rejects queued parallel tool calls on cancellation without invoking onAssistant for queued entries', async () => {
    const promptEntered = deferred<void>(),
      t1Entered = deferred<void>(),
      t1Hold = deferred<void>(),
      agentDone = deferred<void>();
    const controller = new AbortController();
    const wire = acpMemoryWire(
      acpAgent(async () => {
        promptEntered.resolve();
        await agentDone.promise;
        return { stopReason: 'end_turn' };
      }),
    );
    const onAssistant = vi.fn(async (batch: CliAssistantBatch) => {
      t1Entered.resolve();
      await t1Hold.promise;
      return [{ id: batch.toolCalls[0]!.id, output: 'NEVER', isError: false }];
    });
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({ mode: 'closure-tools', tools: [tool], signal: controller.signal }),
      callbacks: callbacks({ onAssistant }),
      assertCurrent: async () => {},
      profileMcp: true,
    });
    const running = turn.run();
    const runningRejected = expect(running).rejects.toThrow();
    try {
      await promptEntered.promise;
      const d1 = turn.nativeDispatch('q1', tool.id, { marker: '1' });
      const d2 = turn.nativeDispatch('q2', tool.id, { marker: '2' });
      const d3 = turn.nativeDispatch('q3', tool.id, { marker: '3' });
      const r1 = expect(d1).rejects.toThrow();
      const r2 = expect(d2).rejects.toThrow();
      const r3 = expect(d3).rejects.toThrow();
      await t1Entered.promise;
      controller.abort(new DOMException('Cancelled while queued', 'AbortError'));
      await Promise.all([r1, r2, r3, runningRejected]);
      expect(onAssistant).toHaveBeenCalledTimes(1);
    } finally {
      t1Hold.resolve();
      agentDone.resolve();
      turn.close();
      wire.connection.close();
    }
  });

  it('runs finish exclusively after queued tools drain and rejects multiple trailing tools [t1, finish, t2, t3] without pendingToolCount race', async () => {
    const t1Entered = deferred<void>(),
      t1Release = deferred<void>();
    const trailingErrors: unknown[] = [];
    const onAssistant = vi.fn(async (batch: CliAssistantBatch) => {
      t1Entered.resolve();
      await t1Release.promise;
      return [{ id: batch.toolCalls[0]!.id, output: 'T1_DONE', isError: false }];
    });
    const wire = acpMemoryWire(
      acpAgent(async () => {
        const d1 = turn.nativeDispatch('pre-1', tool.id, { marker: 'before-finish' });
        const fin = turn.nativeDispatch('fin-1', 'finish', { closureResult: { answer: 'final' } });
        const d2 = turn.nativeDispatch('post-2', tool.id, { marker: 'after-finish-2' });
        const d3 = turn.nativeDispatch('post-3', tool.id, { marker: 'after-finish-3' });
        void fin.catch(() => {});
        const d2Caught = d2.then(
          () => undefined,
          (err) => {
            trailingErrors.push(err);
          },
        );
        const d3Caught = d3.then(
          () => undefined,
          (err) => {
            trailingErrors.push(err);
          },
        );
        await t1Entered.promise;
        t1Release.resolve();
        expect(await d1).toEqual({ ok: true, output: 'T1_DONE' });
        await Promise.all([d2Caught, d3Caught]);
        return { stopReason: 'end_turn' };
      }),
    );
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [tool],
        generation: {
          outputSchema: {
            type: 'object',
            properties: { answer: { type: 'string' } },
            required: ['answer'],
            additionalProperties: false,
          },
        },
      }),
      callbacks: callbacks({ onAssistant }),
      assertCurrent: async () => {},
      profileMcp: true,
    });
    try {
      const res = await turn.run();
      expect(res.text).toBe('{"answer":"final"}');
      expect(trailingErrors).toHaveLength(2);
      for (const err of trailingErrors) {
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('cli-acp-after-finish');
      }
      expect(onAssistant).toHaveBeenCalledTimes(1);
    } finally {
      t1Release.resolve();
      turn.close();
      wire.connection.close();
    }
  });

  it('completes a valid finish turn over real AntigravityAcpMcpHttpServer even when a concurrent trailing tool arrives', async () => {
    const outputSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const onAssistant = vi.fn(async (batch: CliAssistantBatch) => [
      { id: batch.toolCalls[0]!.id, output: 'SHOULD_NOT_RUN', isError: false },
    ]);
    const mcpHttpRef: { current?: Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>> } = {};
    const turnRef: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
    const callMcpHttp = (id: number, name: string, args: Record<string, unknown>) =>
      fetch(mcpHttpRef.current!.serverUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
          ...mcpHttpRef.current!.headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });

    const wire = acpMemoryWire(
      acpAgent(async () => {
        // Concurrently fire `finish` and a trailing `tool` through the real HTTP MCP server
        const finishReq = callMcpHttp(1, 'finish', { closureResult: { answer: 'http-ok' } });
        const trailingReq = callMcpHttp(2, tool.id, { marker: 'concurrent-trailing' });
        void finishReq.catch(() => {});
        void trailingReq.catch(() => {});
        return await new Promise<never>(() => {});
      }),
    );

    const mcpHttp = await createAntigravityAcpMcpHttp({
      tools: [
        { name: tool.id, description: tool.description, inputSchema: tool.parametersJson },
        {
          name: 'finish',
          description: 'Structured finish',
          inputSchema: {
            type: 'object',
            properties: { closureResult: outputSchema },
            required: ['closureResult'],
            additionalProperties: false,
          },
        },
      ],
      token: randomUUID(),
      assertCurrent: async () => {},
      dispatch: (...args) => turnRef.current!.nativeDispatch(...args),
      onError: (error) => {
        turnRef.current!.close(error);
      },
    });
    mcpHttpRef.current = mcpHttp;

    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [tool],
        generation: { outputSchema },
      }),
      callbacks: callbacks({ onAssistant }),
      assertCurrent: async () => {},
      profileMcp: true,
    });
    turnRef.current = turn;
    try {
      const res = await turn.run();
      expect(res.text).toBe('{"answer":"http-ok"}');
      expect(onAssistant).not.toHaveBeenCalled();
    } finally {
      turn.close();
      wire.connection.close();
      await mcpHttp.close();
    }
  });

  it('passes native input images when promptCapabilities.image is true, fails closed when unsupported, and still rejects tool-returned images', async () => {
    const pngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52,
    ]).toString('base64');

    // 1. promptCapabilities.image === true -> passes native image ContentBlock
    let observedPrompt: PromptRequest | undefined;
    const supportedWire = acpMemoryWire(
      acpAgent(
        async ({ params, client }) => {
          observedPrompt = params;
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'I see the PNG.' },
            },
          });
          return { stopReason: 'end_turn' };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentCapabilities: {
              promptCapabilities: { image: true },
              sessionCapabilities: { close: {} },
            },
          }),
        },
      ),
    );
    const onUnsupported1 = vi.fn();
    const supportedTurn = createAntigravityAcpTurn({
      streams: supportedWire.streams,
      input: acpInput({
        messages: [
          {
            role: 'user',
            content: 'Describe image',
            parts: [{ type: 'image', data: pngBase64, mimeType: 'image/png' }],
          },
        ],
      }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
      onImageCapabilityUnsupported: onUnsupported1,
    });
    try {
      const res = await supportedTurn.run();
      expect(res.text).toBe('I see the PNG.');
      expect(onUnsupported1).not.toHaveBeenCalled();
      const blocks = observedPrompt?.prompt ?? [];
      const imageBlocks = blocks.filter((b) => b.type === 'image');
      const textBlocks = blocks.filter((b) => b.type === 'text');
      expect(imageBlocks).toEqual([{ type: 'image', data: pngBase64, mimeType: 'image/png' }]);
      expect(textBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')).not.toContain(
        pngBase64,
      );
    } finally {
      supportedTurn.close();
      supportedWire.connection.close();
    }

    // 2. promptCapabilities.image !== true -> fails closed with ProtocolCapabilityError and invokes callback
    const promptSpy = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    const unsupportedWire = acpMemoryWire(
      acpAgent(promptSpy, {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: {
            promptCapabilities: { image: false },
            sessionCapabilities: { close: {} },
          },
        }),
      }),
    );
    const onUnsupported2 = vi.fn();
    const unsupportedTurn = createAntigravityAcpTurn({
      streams: unsupportedWire.streams,
      input: acpInput({
        messages: [
          {
            role: 'user',
            content: 'Describe image',
            parts: [{ type: 'image', data: pngBase64, mimeType: 'image/png' }],
          },
        ],
      }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
      onImageCapabilityUnsupported: onUnsupported2,
    });
    try {
      await expect(unsupportedTurn.run()).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ProtocolCapabilityError &&
          error.message === 'cli-acp-image-capability-unsupported',
      );
      expect(onUnsupported2).toHaveBeenCalledTimes(1);
      expect(promptSpy).not.toHaveBeenCalled();
    } finally {
      unsupportedTurn.close();
      unsupportedWire.connection.close();
    }

    // 3. Wave 10 S3-P0-4: Tool-returned image degrades safely to text + artifact path + analyze_image guidance (never crashes the turn)
    let toolImgReply: Awaited<ReturnType<typeof toolImgTurn.nativeDispatch>> | undefined;
    const toolImgWire = acpMemoryWire(
      acpAgent(
        async ({ params, client }) => {
          toolImgReply = await toolImgTurn.nativeDispatch('img-tool-1', tool.id, {
            marker: 'return-img',
          });
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'degraded-ok' },
            },
          });
          return { stopReason: 'end_turn' };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentCapabilities: {
              promptCapabilities: { image: true },
              sessionCapabilities: { close: {} },
            },
          }),
        },
      ),
    );
    const toolImgRouter = new AntigravityAcpConnectionRouter(toolImgWire.streams);
    const toolImgTurn = createAntigravityAcpTurn({
      router: toolImgRouter,
      expectedMcpServerName: 'novel-writing',
      keepAliveSessionOnSuccess: true,
      input: acpInput({ mode: 'closure-tools', tools: [tool] }),
      callbacks: callbacks({
        onAssistant: async (batch) => [
          {
            id: batch.toolCalls[0]!.id,
            output: JSON.stringify({
              snapshot: {
                screenshots: [{ path: 'research/browser/shot-1.png', mimeType: 'image/png' }],
              },
            }),
            isError: false,
            metadata: {
              webSnapshot: {
                screenshots: [{ path: 'research/browser/shot-1.png', mimeType: 'image/png' }],
              },
            },
            parts: [{ type: 'image', data: pngBase64, mimeType: 'image/png' }],
          },
        ],
      }),
      assertCurrent: async () => {},
      profileMcp: true,
    });
    try {
      const done = await toolImgTurn.run();
      expect(done.text).toBe('degraded-ok');
      expect(toolImgReply).toMatchObject({ ok: true });
      if (toolImgReply && toolImgReply.ok) {
        expect(toolImgReply.output).toContain('ACP 多模态降级提示');
        expect(toolImgReply.output).toContain('research/browser/shot-1.png');
        expect(toolImgReply.output).toContain('analyze_image');
        expect(toolImgReply.metadata).toMatchObject({
          acpDegradedToolImages: {
            count: 1,
            mimeTypes: ['image/png'],
            paths: ['research/browser/shot-1.png'],
          },
        });
      }
      const committedToolMsg = done.keptAliveSession?.turnCommittedMessages.find(
        (m) => m.role === 'tool',
      );
      expect(committedToolMsg?.content).toContain('ACP 多模态降级提示');
      expect(committedToolMsg?.parts).toBeUndefined();
    } finally {
      toolImgTurn.close();
      toolImgRouter.close();
      toolImgWire.connection.close();
    }
  });

  it('reuses a kept-alive session incrementally on success and automatically retires it on failure', async () => {
    let newSessionCount = 0;
    let closeSessionCount = 0;
    const promptsSeen: PromptRequest[] = [];
    let turnNumber = 0;

    const app = acpAgent(
      async ({ params, client }) => {
        promptsSeen.push(params);
        turnNumber++;
        if (turnNumber === 1) {
          const reply = await turn1.nativeDispatch('t1-tool', tool.id, { marker: 'm1' });
          expect(reply).toEqual({ ok: true, output: 'T1_TOOL_RESULT' });
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Answer 1.' },
            },
          });
          return { stopReason: 'end_turn' };
        }
        if (turnNumber === 2) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Answer 2.' },
            },
          });
          return { stopReason: 'end_turn' };
        }
        return { stopReason: 'max_tokens' };
      },
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        }),
        newSession: () => {
          newSessionCount++;
          return { sessionId: `warm-session-${newSessionCount}` };
        },
        closeSession: () => {
          closeSessionCount++;
          return {};
        },
      },
    );

    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    const turn1 = createAntigravityAcpTurn({
      router,
      expectedMcpServerName: 'novel-writing',
      keepAliveSessionOnSuccess: true,
      input: acpInput({
        mode: 'closure-tools',
        tools: [tool],
        messages: [{ role: 'user', content: 'Turn 1 prompt' }],
      }),
      callbacks: callbacks({
        onAssistant: async (batch) => [
          { id: batch.toolCalls[0]!.id, output: 'T1_TOOL_RESULT', isError: false },
        ],
      }),
      assertCurrent: async () => {},
      profileMcp: true,
    });

    try {
      // Turn 1 opens session, executes tool, completes cleanly, and keeps handle alive
      const res1 = await turn1.run();
      turn1.close(); // Caller finally calling close() must NOT retire a kept-alive handle
      expect(res1.text).toBe('Answer 1.');
      expect(res1.keptAliveSession).toBeDefined();
      expect(res1.keptAliveSession!.handle.sessionId).toBe('warm-session-1');
      expect(res1.keptAliveSession!.turnCommittedMessages).toHaveLength(3);
      expect(res1.keptAliveSession!.turnCommittedMessages[0]!.role).toBe('assistant');
      expect(res1.keptAliveSession!.turnCommittedMessages[1]!.role).toBe('tool');
      expect(res1.keptAliveSession!.turnCommittedMessages[2]).toEqual({
        role: 'assistant',
        content: 'Answer 1.',
      });
      expect(newSessionCount).toBe(1);
      expect(closeSessionCount).toBe(0);

      // Turn 2 reuses handle incrementally (no newSession, continuation payload only)
      const cb2 = callbacks();
      const turn2 = createAntigravityAcpTurn({
        router,
        reusedSession: {
          handle: res1.keptAliveSession!.handle,
          suffixMessages: [{ role: 'user', content: 'Turn 2 follow-up' }],
          prefixLength: 4,
        },
        keepAliveSessionOnSuccess: true,
        input: acpInput({
          requestId: 'request-2',
          mode: 'closure-tools',
          tools: [tool],
          messages: [
            { role: 'user', content: 'Turn 1 prompt' },
            ...res1.keptAliveSession!.turnCommittedMessages,
            { role: 'user', content: 'Turn 2 follow-up' },
          ],
        }),
        callbacks: cb2,
        assertCurrent: async () => {},
        profileMcp: true,
      });
      const res2 = await turn2.run();
      turn2.close();
      expect(res2.text).toBe('Answer 2.');
      expect(res2.keptAliveSession?.handle).toBe(res1.keptAliveSession!.handle);
      expect(newSessionCount).toBe(1);
      expect(closeSessionCount).toBe(0);
      expect(vi.mocked(cb2.onDelta).mock.calls).toEqual([['text', 'Answer 2.']]);
      const t2Texts = promptsSeen[1]!.prompt.map((b) => (b.type === 'text' ? b.text : ''));
      expect(t2Texts).toHaveLength(1);
      expect(t2Texts[0]).toContain('Closure continuation messages (JSON):');
      expect(t2Texts[0]).toContain('Turn 2 follow-up');
      expect(t2Texts[0]).not.toContain('Turn 1 prompt');

      // Turn 3 reuses handle and fails with non-end_turn -> handle is automatically retired!
      const turn3 = createAntigravityAcpTurn({
        router,
        reusedSession: {
          handle: res2.keptAliveSession!.handle,
          suffixMessages: [{ role: 'user', content: 'Turn 3 fails' }],
          prefixLength: 6,
        },
        keepAliveSessionOnSuccess: true,
        input: acpInput({ requestId: 'request-3', mode: 'closure-tools', tools: [tool] }),
        callbacks: callbacks(),
        assertCurrent: async () => {},
        profileMcp: true,
      });
      await expect(turn3.run()).rejects.toThrow('acp-spike-stopped:max_tokens');
      expect(closeSessionCount).toBe(1);
    } finally {
      router.close();
      wire.connection.close();
    }
  });

  it('classifies new Wave 2 ACP diagnostic codes in whitelist without leaking details', () => {
    expect(
      extractSafeCliErrorInfo(new ProtocolCapabilityError('cli-acp-image-capability-unsupported')),
    ).toEqual({
      errorCode: 'cli-acp-image-capability-unsupported',
      failureKind: 'acp-capability',
      providerKind: 'antigravity-cli',
      stage: 'image-capability',
    });
    expect(extractSafeCliErrorInfo(new Error('cli-acp-session-idle-no-active-turn'))).toEqual({
      errorCode: 'cli-acp-session-idle-no-active-turn',
      failureKind: 'acp-session-pool',
      providerKind: 'antigravity-cli',
      stage: 'session-idle',
    });
  });

  it('coerces stringified array/object tool arguments in keptAliveSession.turnCommittedMessages without altering callbacks.onAssistant input', async () => {
    const schemaTool = {
      id: 'structured_writer',
      description: 'Tool with array, object, and string params',
      parametersJson: {
        type: 'object',
        properties: {
          tags: { type: 'array', items: { type: 'string' } },
          meta: {
            type: 'object',
            properties: { chapter: { type: 'number' } },
            required: ['chapter'],
          },
          note: { type: 'string' },
        },
        required: ['tags', 'meta', 'note'],
      },
    };
    const rawArgsFromModel = {
      tags: '["arc1","climax"]',
      meta: '{"chapter":12}',
      note: '["must-stay-string"]',
    };
    let seenByOnAssistant: Record<string, unknown> | undefined;

    const app = acpAgent(async ({ params, client }) => {
      const reply = await turn.nativeDispatch('coerce-1', schemaTool.id, rawArgsFromModel);
      expect(reply).toEqual({ ok: true, output: 'WRITTEN' });
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
      });
      return { stopReason: 'end_turn' };
    });
    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    const turn = createAntigravityAcpTurn({
      router,
      expectedMcpServerName: 'novel-writing',
      keepAliveSessionOnSuccess: true,
      input: acpInput({ mode: 'closure-tools', tools: [schemaTool] }),
      callbacks: callbacks({
        onAssistant: async (batch) => {
          seenByOnAssistant = batch.toolCalls[0]!.arguments;
          return [{ id: batch.toolCalls[0]!.id, output: 'WRITTEN', isError: false }];
        },
      }),
      assertCurrent: async () => {},
      profileMcp: true,
    });
    try {
      const res = await turn.run();
      // callbacks.onAssistant still received raw uncoerced args unchanged
      expect(seenByOnAssistant).toEqual(rawArgsFromModel);
      // keptAliveSession.turnCommittedMessages recorded schema-coerced args matching Pi SQLite persistence
      const committedAssistant = res.keptAliveSession?.turnCommittedMessages[0];
      expect(committedAssistant?.role).toBe('assistant');
      const committedArgs = JSON.parse(
        (committedAssistant as { toolCalls: Array<{ arguments: string }> }).toolCalls[0]!.arguments,
      );
      expect(committedArgs).toEqual({
        tags: ['arc1', 'climax'],
        meta: { chapter: 12 },
        note: '["must-stay-string"]',
      });
    } finally {
      await router.close();
      wire.connection.close();
    }
  });

  it('carries lastOccupancy across reused sessions and triggers occupancy-shrink + retire when Turn 2 drops below Turn 1 baseline', async () => {
    let closeSessionCount = 0;
    let promptCount = 0;
    const app = acpAgent(
      async ({ params, client }) => {
        promptCount++;
        if (promptCount === 1) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'usage_update', used: 180_000, size: 256_000 },
          });
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Turn 1 ok.' },
            },
          });
          return { stopReason: 'end_turn' };
        }
        // Turn 2 first frame drops below Turn 1's 180_000 baseline -> silent provider compaction
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 24_000, size: 256_000 },
        });
        return { stopReason: 'end_turn' };
      },
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        }),
        closeSession: () => {
          closeSessionCount++;
          return {};
        },
      },
    );
    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    const turn1 = createAntigravityAcpTurn({
      router,
      keepAliveSessionOnSuccess: true,
      input: acpInput({ messages: [{ role: 'user', content: 'Turn 1' }] }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      const res1 = await turn1.run();
      turn1.close();
      expect(res1.keptAliveSession?.lastOccupancy).toBe(180_000);
      expect(closeSessionCount).toBe(0);

      const turn2 = createAntigravityAcpTurn({
        router,
        reusedSession: {
          handle: res1.keptAliveSession!.handle,
          suffixMessages: [{ role: 'user', content: 'Turn 2' }],
          prefixLength: 2,
          lastOccupancy: res1.keptAliveSession!.lastOccupancy,
        },
        keepAliveSessionOnSuccess: true,
        input: acpInput({
          requestId: 'request-2',
          messages: [{ role: 'user', content: 'Turn 2' }],
        }),
        callbacks: callbacks(),
        assertCurrent: async () => {},
      });
      await expect(turn2.run()).rejects.toMatchObject({
        name: 'AntigravityAcpContextResetError',
        code: 'cli-acp-native-compaction-required',
        boundary: 'occupancy-shrink',
      });
      expect(closeSessionCount).toBe(1);
    } finally {
      router.close();
      wire.connection.close();
    }
  });

  it('recovers cleanly from AGY 1.5.14 discarded retry with small occupancy dip (61056 -> 60302) without duplicating draft #1 or false compaction', async () => {
    const app = acpAgent(
      async ({ params, client }) => {
        // Step 1: initial reasoning + occupancy 61056 + draft #1
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '草稿一思考' },
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 61_056, size: 256_000 },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '草稿一：不该被拼接进终稿的旧段落。' },
          },
        });
        // AGY 1.5.14 discarded retry notice
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\nA response attempt was discarded because it contained an improperly formatted function call.\nPlease use a properly formatted function call.\nRetries remaining: 3\n',
            },
          },
        });
        // Step 2: occupancy dips slightly to 60302 (-754 / -1.2%) + clean draft #2
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 60_302, size: 256_000 },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '草稿二思考' },
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '正文二：干净的最终输出内容。' },
          },
        });
        return { stopReason: 'end_turn' };
      },
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        }),
      },
    );
    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    const turn = createAntigravityAcpTurn({
      router,
      keepAliveSessionOnSuccess: true,
      input: acpInput({ messages: [{ role: 'user', content: 'Write chapter 12' }] }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      const result = await turn.run();
      turn.close();
      expect(result.text).toBe('正文二：干净的最终输出内容。');
      expect(result.text).not.toContain('草稿一');
      expect(result.text).not.toContain('A response attempt was discarded');
      expect(result.text).not.toContain('Retries remaining');
      expect(result.keptAliveSession?.lastOccupancy).toBe(60_302);
      expect(result.keptAliveSession?.turnCommittedMessages).toEqual([
        {
          role: 'assistant',
          content: '正文二：干净的最终输出内容。',
          reasoning_content: '草稿二思考',
        },
      ]);
    } finally {
      await router.close();
      wire.connection.close();
    }
  });

  it('recalibrates baseline once after onAttemptDiscarded, ignores minor dips without discard, and still fails on cliff shrink or explicit compaction', async () => {
    // 1. Minor dip (61056 -> 60302) without discard notice does NOT trigger occupancy-shrink
    const minorDipWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        for (const used of [61_056, 60_302]) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'usage_update', used, size: 256_000 },
          });
        }
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '稳定输出' },
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    const minorDipTurn = createAntigravityAcpTurn({
      streams: minorDipWire.streams,
      input: acpInput(),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      const res = await minorDipTurn.run();
      expect(res.text).toBe('稳定输出');
    } finally {
      minorDipTurn.close();
      minorDipWire.connection.close();
    }

    // 2. First usage_update after onAttemptDiscarded recalibrates even a large drop, then a subsequent cliff drop STILL triggers occupancy-shrink
    const recalThenCliffWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 100_000, size: 256_000 },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '草稿一\nA response attempt was discarded.\nRetries remaining: 2\n',
            },
          },
        });
        // First usage_update after discard recalibrates baseline (100_000 -> 60_000) without error
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 60_000, size: 256_000 },
        });
        // Subsequent cliff shrink (60_000 -> 12_000: drop 48K >= 16K and 12K < 45K) MUST still throw occupancy-shrink
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 12_000, size: 256_000 },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    const recalThenCliffTurn = createAntigravityAcpTurn({
      streams: recalThenCliffWire.streams,
      input: acpInput(),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      await expect(recalThenCliffTurn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpContextResetError',
        code: 'cli-acp-native-compaction-required',
        boundary: 'occupancy-shrink',
      });
    } finally {
      recalThenCliffTurn.close();
      recalThenCliffWire.connection.close();
    }

    // 3. Explicit compaction_update still throws provider-compaction immediately even right after onAttemptDiscarded
    const explicitAfterDiscardApp = unstableAgent()
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1 }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'synthetic-session' }))
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'A response attempt was discarded.\n' },
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'compaction_update',
            compactionId: 'explicit-after-discard',
            status: 'completed',
            summary: [{ type: 'text', text: 'PRIVATE_SUMMARY' }],
          },
        });
        return { stopReason: 'end_turn' };
      });
    const explicitWire = acpMemoryWire(explicitAfterDiscardApp);
    const explicitTurn = createAntigravityAcpTurn({
      streams: explicitWire.streams,
      input: acpInput(),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      await expect(explicitTurn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpContextResetError',
        code: 'cli-acp-native-compaction-required',
        boundary: 'provider-compaction',
      });
    } finally {
      explicitTurn.close();
      explicitWire.connection.close();
    }
  });

  it('finalizes prompt blocks before recording a visible round so dynamic slash-command defusal overflow fails closed with zero phantom rounds', async () => {
    const promptSpy = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    const baseUserPrefix = 'Please trigger /dyn-expand right at the boundary: ';
    const probeInput = acpInput({
      messages: [{ role: 'user', content: baseUserPrefix }],
    });
    const probeBytes = nativeAgySegments(probeInput.system, probeInput.messages, false, undefined, {
      closureTools: false,
    }).reduce((total, segment) => total + Buffer.byteLength(segment, 'utf8'), 0);
    const exactUserContent =
      baseUserPrefix + 'a'.repeat(QUALIFIED_INPUT_TRANSFER_BYTES - probeBytes);
    const exactInput = acpInput({
      messages: [{ role: 'user', content: exactUserContent }],
    });
    const exactSegmentsBytes = nativeAgySegments(
      exactInput.system,
      exactInput.messages,
      false,
      undefined,
      { closureTools: false },
    ).reduce((total, segment) => total + Buffer.byteLength(segment, 'utf8'), 0);
    expect(exactSegmentsBytes).toBe(QUALIFIED_INPUT_TRANSFER_BYTES);

    const wire = acpMemoryWire(
      acpAgent(promptSpy, {
        newSession: async ({ client }) => {
          await client.notify(methods.client.session.update, {
            sessionId: 'synthetic-session',
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                { name: 'dyn-expand', description: 'Dynamic custom slash command' },
              ],
            },
          });
          return { sessionId: 'synthetic-session' };
        },
      }),
    );
    const cb = callbacks();
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: exactInput,
      callbacks: cb,
      assertCurrent: async () => {},
    });
    try {
      await expect(turn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpInputTransferError',
        code: 'cli-acp-input-transfer-unqualified',
        message: 'cli-acp-input-transfer-unqualified',
        inputBytes: QUALIFIED_INPUT_TRANSFER_BYTES + 3,
      });
      expect(promptSpy).not.toHaveBeenCalled();
      expect(cb.onVisibleRound).not.toHaveBeenCalled();
      expect(cb.onDelta).not.toHaveBeenCalled();
      expect(cb.onAssistant).not.toHaveBeenCalled();
      expect(cb.onUsage).not.toHaveBeenCalled();
    } finally {
      turn.close();
      wire.connection.close();
    }
  });

  it('gracefully parks a warm session after terminal tool ack (suppressing post-terminal output/tools) and falls back cleanly on timeout', async () => {
    const presentTool = {
      id: 'present_result',
      description: 'Deliver terminal answer to author',
      parametersJson: { type: 'object', properties: { summary: { type: 'string' } } },
    };

    // 1. Clean terminal park: armTerminalPark returns ack over MCP, suppresses stray post-terminal text/thoughts,
    // rejects any post-terminal tool attempt, and parks keptAliveSession on end_turn with [assistant, tool] only.
    const turnBox: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
    let receivedMcpReply: unknown;
    const app = acpAgent(
      async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '思考交付' },
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '准备交付' },
          },
        });
        // Flush in-memory stream notifications before direct nativeDispatch call
        await new Promise((r) => setTimeout(r, 15));
        receivedMcpReply = await turnBox.current!.nativeDispatch('term-1', 'present_result', {
          summary: '最终成果',
        });
        // Stray chatter and thoughts after terminal ack must be strictly suppressed!
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '多余思考' },
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '多余尾巴文本' },
          },
        });
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        };
      },
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        }),
      },
    );
    const wire = acpMemoryWire(app);
    const router = new AntigravityAcpConnectionRouter(wire.streams);
    const deltas: Array<{ field: string; text: string }> = [];
    const cb = callbacks({
      onDelta: (field, text) => {
        deltas.push({ field, text });
      },
      onAssistant: async (batch) => {
        const armed = turnBox.current!.armTerminalPark();
        expect(armed.armed).toBe(true);
        return [{ id: batch.toolCalls[0]!.id, output: '{"delivered":true}', isError: false }];
      },
    });
    const turnRef = createAntigravityAcpTurn({
      router,
      keepAliveSessionOnSuccess: true,
      terminalParkTimeoutMs: 1_500,
      input: acpInput({
        mode: 'closure-tools',
        tools: [presentTool],
        messages: [{ role: 'user', content: '交付定稿' }],
      }),
      callbacks: cb,
      assertCurrent: async () => {},
    });
    turnBox.current = turnRef;
    try {
      const res = await turnRef.run([
        { type: 'http', name: 'novel-writing', url: 'http://127.0.0.1:1/mcp', headers: [] },
      ]);
      expect(receivedMcpReply).toEqual({ ok: true, output: ACP_TERMINAL_TOOL_ACK_TEXT });
      expect(res.terminalParked).toBe(true);
      expect(res.text).toBe('');
      expect(res.keptAliveSession).toBeDefined();
      expect(res.keptAliveSession?.turnCommittedMessages).toEqual([
        {
          role: 'assistant',
          content: '准备交付',
          reasoning_content: '思考交付',
          toolCalls: [
            {
              id: expect.stringContaining(':acp:tool:term-1'),
              name: 'present_result',
              arguments: JSON.stringify({ summary: '最终成果' }),
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: expect.stringContaining(':acp:tool:term-1'),
          content: '{"delivered":true}',
          isError: false,
        },
      ]);
      expect(
        deltas.some((d) => d.text.includes('多余尾巴文本') || d.text.includes('多余思考')),
      ).toBe(false);
      await res.keptAliveSession!.handle.retire();
    } finally {
      await router.close();
      wire.connection.close();
    }

    // 2. Timeout fallback: hung end_turn after terminal ack fails cleanly with AntigravityAcpTerminalParkTimeoutError.
    const timeoutTurnBox: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
    const hang = deferred<{ stopReason: 'end_turn' }>();
    const timeoutApp = acpAgent(
      async () => {
        await timeoutTurnBox.current!.nativeDispatch('term-hang', 'present_result', {
          summary: '挂起测试',
        });
        return await hang.promise;
      },
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        }),
      },
    );
    const timeoutWire = acpMemoryWire(timeoutApp);
    const timeoutRouter = new AntigravityAcpConnectionRouter(timeoutWire.streams);
    const timeoutTurnRef = createAntigravityAcpTurn({
      router: timeoutRouter,
      keepAliveSessionOnSuccess: true,
      terminalParkTimeoutMs: 60,
      input: acpInput({
        mode: 'closure-tools',
        tools: [presentTool],
        messages: [{ role: 'user', content: '交付挂起' }],
      }),
      callbacks: callbacks({
        onAssistant: async (batch) => {
          expect(timeoutTurnBox.current!.armTerminalPark().armed).toBe(true);
          return [{ id: batch.toolCalls[0]!.id, output: '{"delivered":true}', isError: false }];
        },
      }),
      assertCurrent: async () => {},
    });
    timeoutTurnBox.current = timeoutTurnRef;
    try {
      await expect(
        timeoutTurnRef.run([
          { type: 'http', name: 'novel-writing', url: 'http://127.0.0.1:1/mcp', headers: [] },
        ]),
      ).rejects.toBeInstanceOf(AntigravityAcpTerminalParkTimeoutError);
    } finally {
      hang.resolve({ stopReason: 'end_turn' });
      await timeoutRouter.close();
      timeoutWire.connection.close();
    }

    // 3. Major #3: terminal tool returning `isError: true` MUST fail closed in both
    // `readCommittedAcpTerminalReplies` and `antigravityAcpTurn` (never send fake success ack or park).
    expect(
      await readCommittedAcpTerminalReplies({
        toolCalls: [{ id: 'tc-err-1' }],
        replies: new Map([['tc-err-1', { id: 'tc-err-1', output: 'failed', isError: true }]]),
      }),
    ).toBeUndefined();
    expect(
      await readCommittedAcpTerminalReplies({
        toolCalls: [{ id: 'tc-err-2' }],
        replies: new Map(),
        readReceipts: async () => [
          {
            message: {
              role: 'toolResult',
              toolCallId: 'tc-err-2',
              toolName: 'present_result',
              content: [{ type: 'text', text: 'failed' }],
              isError: true,
              timestamp: 1,
            },
          },
        ],
      }),
    ).toBeUndefined();

    const errorReplyTurnBox: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
    let errorReplyDispatchFailed = false;
    const errorReplyWire = acpMemoryWire(
      acpAgent(
        async () => {
          try {
            await errorReplyTurnBox.current!.nativeDispatch('term-err', 'present_result', {
              summary: '错误交付',
            });
          } catch {
            errorReplyDispatchFailed = true;
          }
          return { stopReason: 'end_turn' };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          }),
        },
      ),
    );
    const errorReplyRouter = new AntigravityAcpConnectionRouter(errorReplyWire.streams);
    const errorReplyTurnRef = createAntigravityAcpTurn({
      router: errorReplyRouter,
      keepAliveSessionOnSuccess: true,
      terminalParkTimeoutMs: 500,
      input: acpInput({
        mode: 'closure-tools',
        tools: [presentTool],
        messages: [{ role: 'user', content: '错误终态回执测试' }],
      }),
      callbacks: callbacks({
        onAssistant: async (batch) => {
          expect(errorReplyTurnBox.current!.armTerminalPark().armed).toBe(true);
          return [{ id: batch.toolCalls[0]!.id, output: 'validation failed', isError: true }];
        },
      }),
      assertCurrent: async () => {},
    });
    errorReplyTurnBox.current = errorReplyTurnRef;
    try {
      await expect(
        errorReplyTurnRef.run([
          { type: 'http', name: 'novel-writing', url: 'http://127.0.0.1:1/mcp', headers: [] },
        ]),
      ).rejects.toThrow('cli-acp-terminal-park-error-reply');
      expect(errorReplyDispatchFailed).toBe(true);
    } finally {
      await errorReplyRouter.close();
      errorReplyWire.connection.close();
    }

    // 4. Minor #5: while `terminalParkArmed`, `tool_call_update` is tolerated (completion frame of
    // committed terminal tool), whereas a NEW `tool_call` or disqualified tool call on a reused session
    // MUST fail closed with `cli-acp-after-terminal-park` so a dirty session is never parked.
    const rogueToolTurnBox: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
    const rogueToolWire = acpMemoryWire(
      acpAgent(
        async ({ params, client }) => {
          await rogueToolTurnBox.current!.nativeDispatch('term-rogue', 'present_result', {
            summary: '交付后违规调工具',
          });
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'term-rogue',
              status: 'completed',
            },
          });
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'rogue-new-call',
              title: 'read_chapters',
              status: 'pending',
            },
          });
          return { stopReason: 'end_turn' };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          }),
        },
      ),
    );
    const rogueToolRouter = new AntigravityAcpConnectionRouter(rogueToolWire.streams);
    const rogueToolTurnRef = createAntigravityAcpTurn({
      router: rogueToolRouter,
      keepAliveSessionOnSuccess: true,
      terminalParkTimeoutMs: 500,
      input: acpInput({
        mode: 'closure-tools',
        tools: [presentTool],
        messages: [{ role: 'user', content: '终态后发新 tool_call 测试' }],
      }),
      callbacks: callbacks({
        onAssistant: async (batch) => {
          expect(rogueToolTurnBox.current!.armTerminalPark().armed).toBe(true);
          return [{ id: batch.toolCalls[0]!.id, output: '{"delivered":true}', isError: false }];
        },
      }),
      assertCurrent: async () => {},
    });
    rogueToolTurnBox.current = rogueToolTurnRef;
    try {
      await expect(
        rogueToolTurnRef.run([
          { type: 'http', name: 'novel-writing', url: 'http://127.0.0.1:1/mcp', headers: [] },
        ]),
      ).rejects.toThrow('cli-acp-after-terminal-park');
    } finally {
      await rogueToolRouter.close();
      rogueToolWire.connection.close();
    }

    // Verify `reusedSession` binds `handleDisqualifiedToolCall` (not raw `options.onDisqualifiedToolCall`)
    const reusedTurnBox: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
    const reusedWire = acpMemoryWire(
      acpAgent(
        async ({ params, client }) => {
          await reusedTurnBox.current!.nativeDispatch('term-reused', 'present_result', {
            summary: '复用会话终态',
          });
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'host-builtin-rogue',
              title: 'search_web [url]',
              kind: 'fetch',
              status: 'pending',
            },
          });
          return { stopReason: 'end_turn' };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          }),
        },
      ),
    );
    const reusedRouter = new AntigravityAcpConnectionRouter(reusedWire.streams);
    const reusedSig = new AbortController().signal;
    await reusedRouter.initialize(reusedSig);
    const reusedHandle = await reusedRouter.openSession(
      {
        request: { cwd: process.cwd(), mcpServers: [] },
        onUpdate: () => {},
        expectedMcpServerName: 'novel_writing_reused',
      },
      reusedSig,
    );
    const observedDisqualified: string[] = [];
    const reusedTurnRef = createAntigravityAcpTurn({
      router: reusedRouter,
      reusedSession: {
        handle: reusedHandle,
        suffixMessages: [{ role: 'user', content: '第二轮终态测试' }],
        prefixLength: 1,
      },
      keepAliveSessionOnSuccess: true,
      terminalParkTimeoutMs: 500,
      onDisqualifiedToolCall: (event) => {
        if (event.toolCallId) observedDisqualified.push(event.toolCallId);
      },
      input: acpInput({
        mode: 'closure-tools',
        tools: [presentTool],
        messages: [
          { role: 'user', content: '第一轮' },
          { role: 'user', content: '第二轮终态测试' },
        ],
      }),
      callbacks: callbacks({
        onAssistant: async (batch) => {
          expect(reusedTurnBox.current!.armTerminalPark().armed).toBe(true);
          return [{ id: batch.toolCalls[0]!.id, output: '{"delivered":true}', isError: false }];
        },
      }),
      assertCurrent: async () => {},
    });
    reusedTurnBox.current = reusedTurnRef;
    try {
      await expect(reusedTurnRef.run()).rejects.toThrow('cli-acp-after-terminal-park');
      expect(observedDisqualified).toContain('host-builtin-rogue');
    } finally {
      await reusedRouter.close();
      reusedWire.connection.close();
    }
  });

  it('Wave C Chunked Seed Replay executes silent seed rounds with zero leaked deltas/rounds and fails closed on seed refusal or tool call', async () => {
    const bigSystem = '系统写作基线指令。'.repeat(2_000); // ~54 KB
    const bigMessages = [
      { role: 'user' as const, content: `U1_${'一'.repeat(16_000)}` },
      { role: 'assistant' as const, content: `A1_${'甲'.repeat(16_000)}` },
      { role: 'user' as const, content: `U2_${'二'.repeat(16_000)}` },
      { role: 'assistant' as const, content: `A2_${'乙'.repeat(16_000)}` },
      { role: 'user' as const, content: 'FINAL_QUESTION_AFTER_SEED' },
    ];

    // 1. Happy path: 1–3 silent seed rounds -> final active round succeeds with zero leaked seed output!
    const receivedPrompts: string[] = [];
    const happyWire = acpMemoryWire(
      acpAgent(
        async ({ params, client }) => {
          const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
          receivedPrompts.push(text);
          if (/\[Context Seed \d+\/\d+\]/.test(text)) {
            // Seed emits thought + "OK" which MUST be completely suppressed from callbacks & result!
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'SEED_THOUGHT_SECRET' },
              },
            });
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'OK_SEED_NEVER_LEAK' },
              },
            });
            return {
              stopReason: 'end_turn',
              usage: { inputTokens: 200, outputTokens: 2, totalTokens: 202 },
            };
          }
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'REAL_FINAL_ANSWER' },
            },
          });
          return {
            stopReason: 'end_turn',
            usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 },
          };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          }),
        },
      ),
    );
    const happyRouter = new AntigravityAcpConnectionRouter(happyWire.streams);
    const streamedDeltas: string[] = [];
    const happyCb = callbacks({
      onDelta: (_field, chunk) => {
        streamedDeltas.push(chunk);
      },
    });
    const happyTurn = createAntigravityAcpTurn({
      router: happyRouter,
      keepAliveSessionOnSuccess: true,
      allowChunkedSeedReplay: true,
      input: acpInput({ system: bigSystem, messages: bigMessages }),
      callbacks: happyCb,
      assertCurrent: async () => {},
    });
    try {
      const result = await happyTurn.run();
      expect(receivedPrompts.length).toBeGreaterThanOrEqual(2);
      expect(receivedPrompts[0]).toContain('[Context Seed 1/');
      expect(receivedPrompts.at(-1)).toContain('[Context Seed Complete');
      expect(receivedPrompts.at(-1)).toContain('FINAL_QUESTION_AFTER_SEED');
      expect(result.text).toBe('REAL_FINAL_ANSWER');
      expect(streamedDeltas.join('')).toBe('REAL_FINAL_ANSWER');
      expect(streamedDeltas.join('')).not.toContain('OK_SEED_NEVER_LEAK');
      expect(streamedDeltas.join('')).not.toContain('SEED_THOUGHT_SECRET');
      expect(happyCb.onVisibleRound).toHaveBeenCalledTimes(1);
      // Seed usage + final usage are both accounted honestly
      expect(result.usage?.totalTokens).toBeGreaterThanOrEqual(532);
      expect(result.keptAliveSession).toBeDefined();
      await result.keptAliveSession!.handle.retire();
    } finally {
      await happyRouter.close();
      happyWire.connection.close();
    }

    // 2. Seed round refusal preserves AntigravityAcpStopError instead of disguising as input transfer error.
    const refusalWire = acpMemoryWire(acpAgent(async () => ({ stopReason: 'refusal' })));
    const refusalTurn = createAntigravityAcpTurn({
      streams: refusalWire.streams,
      allowChunkedSeedReplay: true,
      input: acpInput({ system: bigSystem, messages: bigMessages }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      await expect(refusalTurn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpStopError',
        stopReason: 'refusal',
      });
    } finally {
      refusalTurn.close();
      refusalWire.connection.close();
    }

    // 2b. Seed round runtime RPC exception propagates real error instead of disguising as input transfer error.
    const seedRpcErrWire = acpMemoryWire(
      acpAgent(async () => {
        throw new Error('upstream-seed-rpc-503');
      }),
    );
    const seedRpcErrTurn = createAntigravityAcpTurn({
      streams: seedRpcErrWire.streams,
      allowChunkedSeedReplay: true,
      input: acpInput({ system: bigSystem, messages: bigMessages }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      const caught = await seedRpcErrTurn.run().catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).not.toBe('AntigravityAcpInputTransferError');
      expect((caught as Error).message).not.toContain('cli-acp-input-transfer-unqualified');
    } finally {
      seedRpcErrTurn.close();
      seedRpcErrWire.connection.close();
    }

    // 3. Fail-closed: seed round attempting a tool call -> AntigravityAcpInputTransferError!
    const seedToolWire = acpMemoryWire(
      acpAgent(async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'illegal-seed-tool',
            title: 'read_chapters',
            status: 'pending',
          },
        });
        return { stopReason: 'end_turn' };
      }),
    );
    const seedToolTurn = createAntigravityAcpTurn({
      streams: seedToolWire.streams,
      allowChunkedSeedReplay: true,
      input: acpInput({ system: bigSystem, messages: bigMessages }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      await expect(seedToolTurn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpInputTransferError',
        code: 'cli-acp-input-transfer-unqualified',
      });
    } finally {
      seedToolTurn.close();
      seedToolWire.connection.close();
    }

    // 4. Oneshot (text-only, no tools) with single 220 KB Chinese Markdown user message ->
    // succeeds via chunked seed replay with zero leaked seed deltas/rounds, and 600 KB still throws!
    const oneshotSystem = '你是深度推演专家，严格按照证据分析。'.repeat(100); // ~5.4 KB
    const oneshot220Kb = [
      '# 深度推演一次性研究单卡',
      ...Array.from(
        { length: 12 },
        (_, idx) =>
          `## 章节 ${idx + 1} 证据摘录 🧙‍♂️\n\n` +
          `ANCHOR_SEC_${idx + 1}: ` +
          '本地材料与外部考据线索汇总正文，保持完整上下文无损传递。'.repeat(210),
      ),
      '## 结尾指令\nANCHOR_TAIL_DIRECTIVE: 请输出结构化推演结论。',
    ].join('\n');
    expect(Buffer.byteLength(oneshot220Kb, 'utf8')).toBeGreaterThan(210_000);

    const oneshotPrompts: string[] = [];
    const oneshotWire = acpMemoryWire(
      acpAgent(
        async ({ params, client }) => {
          const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
          oneshotPrompts.push(text);
          if (/\[Context Seed \d+\/\d+\]/.test(text)) {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'ONESHOT_SEED_HIDDEN_THOUGHT' },
              },
            });
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'OK_ONESHOT_SEED_SECRET' },
              },
            });
            return { stopReason: 'end_turn' };
          }
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'ONESHOT_220KB_ANSWER_OK' },
            },
          });
          return { stopReason: 'end_turn' };
        },
        {
          initialize: () => ({
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
          }),
        },
      ),
    );
    const oneshotRouter = new AntigravityAcpConnectionRouter(oneshotWire.streams);
    const oneshotDeltas: string[] = [];
    const oneshotCb = callbacks({
      onDelta: (_field, chunk) => {
        oneshotDeltas.push(chunk);
      },
    });
    const oneshotTurn = createAntigravityAcpTurn({
      router: oneshotRouter,
      keepAliveSessionOnSuccess: true,
      allowChunkedSeedReplay: true,
      input: acpInput({
        mode: 'text-only',
        tools: [],
        system: oneshotSystem,
        messages: [{ role: 'user', content: oneshot220Kb }],
      }),
      callbacks: oneshotCb,
      assertCurrent: async () => {},
    });
    try {
      const oneshotRes = await oneshotTurn.run();
      expect(oneshotPrompts.length).toBeGreaterThanOrEqual(2);
      expect(oneshotPrompts.length).toBeLessThanOrEqual(4);
      expect(oneshotPrompts[0]).toContain('[Context Seed 1/');
      expect(oneshotPrompts[0]).toContain('ANCHOR_SEC_1:');
      expect(oneshotPrompts.at(-1)).toContain('[Context Seed Complete');
      expect(oneshotPrompts.at(-1)).toContain('ANCHOR_TAIL_DIRECTIVE:');
      expect(oneshotRes.text).toBe('ONESHOT_220KB_ANSWER_OK');
      expect(oneshotDeltas.join('')).toBe('ONESHOT_220KB_ANSWER_OK');
      expect(oneshotDeltas.join('')).not.toContain('OK_ONESHOT_SEED_SECRET');
      expect(oneshotDeltas.join('')).not.toContain('ONESHOT_SEED_HIDDEN_THOUGHT');
      expect(oneshotCb.onVisibleRound).toHaveBeenCalledTimes(1);
      await oneshotRes.keptAliveSession?.handle.retire();
    } finally {
      await oneshotRouter.close();
      oneshotWire.connection.close();
    }

    // 600 KB single plain-text user message -> strictly Fail-Closed AntigravityAcpInputTransferError
    const over600Wire = acpMemoryWire(acpAgent(async () => ({ stopReason: 'end_turn' })));
    const over600Turn = createAntigravityAcpTurn({
      streams: over600Wire.streams,
      allowChunkedSeedReplay: true,
      input: acpInput({
        mode: 'text-only',
        tools: [],
        system: oneshotSystem,
        messages: [{ role: 'user', content: '超长单条文本。'.repeat(30_000) }],
      }),
      callbacks: callbacks(),
      assertCurrent: async () => {},
    });
    try {
      await expect(over600Turn.run()).rejects.toMatchObject({
        name: 'AntigravityAcpInputTransferError',
        code: 'cli-acp-input-transfer-unqualified',
      });
    } finally {
      over600Turn.close();
      over600Wire.connection.close();
    }
  });

  it('disables ACP stream idle watchdog on unlimited policy while keeping manual abort responsive', async () => {
    vi.useFakeTimers();
    try {
      const hang = deferred<{ stopReason: 'end_turn' }>();
      const wire = acpMemoryWire(acpAgent(async () => hang.promise));
      const controller = new AbortController();
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        requestTimeoutPolicy: 'unlimited',
        input: acpInput({
          mode: 'text-only',
          tools: [],
          signal: controller.signal,
          messages: [{ role: 'user', content: 'long wait' }],
        }),
        callbacks: callbacks(),
        assertCurrent: async () => {},
      });
      const outcome = turn.run().catch((err) => err);
      await vi.advanceTimersByTimeAsync(3_600_000);
      controller.abort(new DOMException('cancelled', 'AbortError'));
      const err = await outcome;
      expect(err?.code).not.toBe('cli-acp-stream-idle-timeout');
      hang.resolve({ stopReason: 'end_turn' });
      turn.close();
      wire.connection.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('prefers explicit preTextIdleTimeoutMs over policy post-reasoning default', () => {
    expect(resolvePostReasoningIdleTimeoutMs(undefined, 90_000, true, 360_000)).toBe(90_000);
    expect(resolvePostReasoningIdleTimeoutMs(undefined, 180_000, false, 360_000)).toBe(360_000);
    expect(resolvePostReasoningIdleTimeoutMs(undefined, 0, false, 0)).toBe(0);
  });
});
