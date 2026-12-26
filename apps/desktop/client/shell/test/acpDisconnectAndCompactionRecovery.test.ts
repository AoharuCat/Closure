import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { methods, type SessionConfigOption } from '@agentclientprotocol/sdk';
import { agent as unstableAgent } from '@agentclientprotocol/sdk/unstable';
import type {
  CliPreparedTurn,
  CliProviderAdapter,
  CliTurnCallbacks,
  ModelRetryStatusEvent,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import type { LiveState } from '@earendil-works/pi-durable';
import type { L3BridgeSessionRecord } from '@closure/shell-core/core/l3RuntimePorts';
const state = vi.hoisted(() => ({
  home: `${process.env.TEMP ?? process.cwd()}/closure-acp-hang-fix-bootstrap`,
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => state.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('unexpected legacy executor');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: () => {
    throw new Error('unexpected HTTP');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected HTTP');
  },
}));

import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import { runWithModelRetryObserver } from '@closure/shell-core/model/modelRetryContext';
import { createAntigravityAcpAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpAdapter';
import { AntigravityAcpConnectionRouter } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpClient';
import { disposeAntigravityAcpHostPool } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHostPool';
import { resetAcpSchedulersForTest } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpScheduler';
import {
  AntigravityAcpInputTransferError,
  AntigravityAcpSilentError,
  AntigravityAcpStreamIdleTimeoutError,
  createAntigravityAcpTurn,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { NativeExternalTurn } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeReleaseGuard';
import { createHostToolsAndProjection } from '../main/runtime/piDurable/dialogueHost/tools/createToolsAndProjection';
import type { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { acpAgent, acpInput, acpMemoryWire, deferred } from './antigravityAcpFixture';

type PiInvocationCarrier = Parameters<NativeExternalTurn['stream']>[3];

function makeCallbacks(
  overrides: Partial<CliTurnCallbacks & { onAttemptDiscarded?: () => void }> = {},
) {
  return {
    onDelta: vi.fn(),
    onUsage: vi.fn(),
    onVisibleRound: vi.fn(),
    onAssistant: vi.fn(async () => [{ id: 'noop', output: 'ok', isError: false }]),
    ...overrides,
  } as CliTurnCallbacks & { onAttemptDiscarded?: () => void };
}

describe('ACP Disconnect Infinite Hang & Auto-Compaction Recovery', () => {
  describe('1. Swallowed API error EOF handling & idle watchdog progress guard', () => {
    it('forwards onRetry for attempt 1 empty-text EOF and does NOT reset idle watchdog on swallowed warnings or usage_update', async () => {
      const hungPrompt = deferred<{ stopReason: 'end_turn' }>();
      let stopNoise = false;
      const app = acpAgent(async ({ params, client }) => {
        // Attempt 1 EOF with zero emitted text -> must forward onRetry and NOT reset watchdog.
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\n⚠ API error (attempt 1): Post "https://api.example": unexpected EOF\n',
            },
          },
        });
        // Keep spamming usage_update and swallowed attempt-1 warnings every 25ms (> 90ms idle timeout).
        void (async () => {
          while (!stopNoise) {
            await new Promise((r) => setTimeout(r, 25));
            if (stopNoise) break;
            try {
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: { sessionUpdate: 'usage_update', used: 12000, size: 200000 },
              });
              await client.notify(methods.client.session.update, {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: '\n⚠ API error (attempt 1): 503 service unavailable\n',
                  },
                },
              });
            } catch {
              break;
            }
          }
        })();
        return hungPrompt.promise;
      });
      const wire = acpMemoryWire(app);
      const retries: ModelRetryStatusEvent[] = [];
      const cb = makeCallbacks({ onRetry: (event) => retries.push(event) });
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(),
        callbacks: cb,
        assertCurrent: async () => {},
        preTextIdleTimeoutMs: 90,
        postTextIdleTimeoutMs: 90,
      });

      try {
        await expect(turn.run()).rejects.toBeInstanceOf(AntigravityAcpStreamIdleTimeoutError);
        expect(retries.length).toBeGreaterThanOrEqual(1);
        expect(retries[0]).toMatchObject({
          attempt: 1,
          reasonCode: 'acp-network',
          delayMs: 0,
        });
      } finally {
        stopNoise = true;
        hungPrompt.resolve({ stopReason: 'end_turn' });
        turn.close();
        wire.connection.close();
      }
    });

    it('discards partial text and fails fast retryably on mid-stream EOF or attempt >= 2 EOF', async () => {
      // Mid-stream EOF after partial text
      const midWire = acpMemoryWire(
        acpAgent(async ({ params, client }) => {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '半截残缺正文' },
            },
          });
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ API error (attempt 1): Post "https://api.example": unexpected EOF\n',
              },
            },
          });
          return { stopReason: 'end_turn' };
        }),
      );
      const discarded = vi.fn();
      const midTurn = createAntigravityAcpTurn({
        streams: midWire.streams,
        input: acpInput(),
        callbacks: makeCallbacks({ onAttemptDiscarded: discarded }),
        assertCurrent: async () => {},
      });
      try {
        await expect(midTurn.run()).rejects.toMatchObject({
          name: 'AntigravityAcpSilentError',
          code: 'cli-acp-network-issue',
          failureKind: 'acp-transport',
          stage: 'stream-eof',
          retryable: true,
        });
        expect(discarded).toHaveBeenCalledTimes(1);
      } finally {
        midTurn.close();
        midWire.connection.close();
      }

      // Attempt >= 2 EOF with empty text
      const attempt2Wire = acpMemoryWire(
        acpAgent(async ({ params, client }) => {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ API error (attempt 2): Post "https://api.example": EOF\n',
              },
            },
          });
          return { stopReason: 'end_turn' };
        }),
      );
      const attempt2Turn = createAntigravityAcpTurn({
        streams: attempt2Wire.streams,
        input: acpInput(),
        callbacks: makeCallbacks(),
        assertCurrent: async () => {},
      });
      try {
        await expect(attempt2Turn.run()).rejects.toMatchObject({
          name: 'AntigravityAcpSilentError',
          code: 'cli-acp-network-issue',
          stage: 'stream-eof',
          retryable: true,
        });
      } finally {
        attempt2Turn.close();
        attempt2Wire.connection.close();
      }
    });

    it('DOES reset idle watchdog on real emitted text, non-empty reasoning, and tool_call progress frames', async () => {
      const app = acpAgent(async ({ params, client }) => {
        // 3 progress frames spaced 45ms apart (> 80ms timeout total, each gap < 80ms)
        await new Promise((r) => setTimeout(r, 45));
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '思考中' },
          },
        });
        await new Promise((r) => setTimeout(r, 45));
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-1',
            title: 'novel-writing:echo',
            kind: 'other',
            status: 'in_progress',
          },
        });
        await new Promise((r) => setTimeout(r, 45));
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '真实正文' },
          },
        });
        await new Promise((r) => setTimeout(r, 45));
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '续写完成' },
          },
        });
        return { stopReason: 'end_turn' };
      });
      const wire = acpMemoryWire(app);
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input: acpInput(),
        callbacks: makeCallbacks(),
        assertCurrent: async () => {},
        preTextIdleTimeoutMs: 85,
        postTextIdleTimeoutMs: 85,
      });
      try {
        const result = await turn.run();
        expect(result.text).toBe('真实正文续写完成');
      } finally {
        turn.close();
        wire.connection.close();
      }
    });
  });

  describe('2. Pre-prompt RPC timeout (initialize / openSession / selectModel)', () => {
    it.each(['initialize', 'open-session', 'select-model'] as const)(
      'bounds stalled %s RPC with retryable AntigravityAcpSilentError and cleans up handles',
      async (stalledStage) => {
        const stalledGate = deferred<never>();
        const modelOptions: SessionConfigOption[] = [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: 'other-model',
            options: [
              { name: 'Other', value: 'other-model' },
              { name: 'Synthetic', value: 'synthetic-model' },
            ],
          },
        ];
        const app = unstableAgent()
          .onRequest(methods.agent.initialize, () =>
            stalledStage === 'initialize' ? stalledGate.promise : { protocolVersion: 1 },
          )
          .onRequest(methods.agent.session.new, () =>
            stalledStage === 'open-session'
              ? stalledGate.promise
              : { sessionId: 'sess-rpc-timeout', configOptions: modelOptions },
          )
          .onRequest(methods.agent.session.setConfigOption, () =>
            stalledStage === 'select-model' ? stalledGate.promise : { configOptions: modelOptions },
          )
          .onRequest(methods.agent.session.prompt, () => ({ stopReason: 'end_turn' as const }));

        const wire = acpMemoryWire(app);
        const router = new AntigravityAcpConnectionRouter(wire.streams);
        const turn = createAntigravityAcpTurn({
          router,
          input: acpInput({ modelId: 'synthetic-model' }),
          callbacks: makeCallbacks(),
          assertCurrent: async () => {},
          selectModel: true,
          prePromptRpcTimeoutMs: 60,
        });

        try {
          await expect(turn.run()).rejects.toMatchObject({
            name: 'AntigravityAcpSilentError',
            code: 'cli-acp-network-issue',
            failureKind: 'acp-transport',
            stage: `rpc-timeout-${stalledStage}`,
            retryable: true,
          });
          // Router slot must not leak after timeout teardown.
          if (stalledStage === 'select-model') {
            expect(router.activeSessionCount).toBe(0);
          }
        } finally {
          turn.close();
          router.close();
          wire.connection.close();
        }
      },
    );
  });

  describe('3. Retryable uncommitted compaction-summary EOF (adapter + NativeExternalTurn)', () => {
    let root: string;

    beforeEach(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-acp-compaction-eof-'));
      state.home = path.join(root, 'home');
      await fs.mkdir(state.home, { recursive: true });
    });

    afterEach(async () => {
      await disposeAntigravityAcpHostPool();
      resetAcpSchedulersForTest();
      state.home = '';
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    });

    it('retries compaction-summary mid-stream EOF cleanly without disabling retry on first chunk', async () => {
      const executable = path.join(root, 'synthetic-agy.exe');
      await fs.writeFile(executable, 'ACP_COMPACTION_BIN', { mode: 0o755 });
      const registry = createAgyBridgeRegistry({ warn: () => {} });
      const modelOptions: SessionConfigOption[] = [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'synthetic-model',
          options: [{ name: 'Synthetic', value: 'synthetic-model' }],
        },
      ];
      let promptCalls = 0;
      const wires: ReturnType<typeof acpMemoryWire>[] = [];

      const adapter = createAntigravityAcpAdapter({
        registry: () => registry,
        homeRoot: path.join(root, 'profiles'),
        qualify: async () => ({
          toolIsolation: 'verified' as const,
          executableVersion: 'synthetic-test-only',
        }),
        retryDelaysMs: [0, 0],
        retrySleep: async () => {},
        prepareLaunch: async () => ({
          executable,
          sourceDigest: 'c'.repeat(64),
          assertCurrent: async () => {},
          configure: () => {},
          async start(opts) {
            const baseRoot =
              typeof opts === 'string' ? opts : (opts?.rootDir ?? path.join(root, 'profiles'));
            const runDir = path.join(baseRoot, `run-${wires.length}`);
            await fs.mkdir(runDir, { recursive: true });
            const app = acpAgent(
              async ({ params, client }) => {
                promptCalls += 1;
                if (promptCalls === 1) {
                  await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'Corrupted partial summary ' },
                    },
                  });
                  await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: {
                        type: 'text',
                        text: '\n⚠ API error (attempt 1): Post "https://api": unexpected EOF\n',
                      },
                    },
                  });
                  return { stopReason: 'end_turn' };
                }
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: '## Goal\nClean retried compaction summary.' },
                  },
                });
                return { stopReason: 'end_turn' };
              },
              {
                newSession: () => ({
                  sessionId: `sess-${wires.length}`,
                  configOptions: modelOptions,
                }),
              },
            ).onRequest(methods.agent.session.setConfigOption, () => ({
              configOptions: modelOptions,
            }));
            const wire = acpMemoryWire(app);
            wires.push(wire);
            return {
              streams: wire.streams,
              workspace: {
                runId: `r-${wires.length}`,
                rootDir: baseRoot,
                runDir,
                geminiDir: path.join(runDir, 'gemini'),
                cwdDir: runDir,
                logFile: path.join(runDir, 'acp.log'),
                markerFile: path.join(runDir, '.closure-agy-ephemeral'),
                cleanup: async () => {
                  await fs.rm(runDir, { recursive: true, force: true });
                },
              },
              close: async () => {
                wire.connection.close();
                await fs.rm(runDir, { recursive: true, force: true });
              },
            };
          },
          finishProcesses: async () => {},
          close: async () => {
            for (const w of wires) w.connection.close();
          },
        }),
      });

      const input = acpInput({
        executable,
        projectPath: root,
        mode: 'text-only',
        tools: [],
        system:
          'You are a context summarization assistant. Produce a structured <summary> checkpoint.',
      });
      const prepared = await adapter.prepareTurn!({
        protocol: input.protocol,
        executable,
        configRef: input.configRef,
        modelId: input.modelId,
      });
      const discarded = vi.fn();
      const retries: ModelRetryStatusEvent[] = [];
      const cb = makeCallbacks({
        onInputMediaAccess: vi.fn(async () => {}),
        onRetry: (event) => retries.push(event),
        onAttemptDiscarded: discarded,
      });
      const retire = registerNativeReleaseValidation(prepared, input, cb, async () => {});
      const unbind = bindPreparedReleaseValidation(prepared, prepared, input, cb);
      try {
        const result = await prepared.run(input, cb);
        expect(promptCalls).toBe(2);
        expect(result.text).toBe('## Goal\nClean retried compaction summary.');
        expect(discarded).toHaveBeenCalledTimes(1);
        expect(retries.some((r) => r.reasonCode === 'acp-network')).toBe(true);
      } finally {
        unbind();
        retire();
        await prepared.close();
      }
    });

    it('admits bounded compaction-summary retries (attempts 2..3) in NativeExternalTurn while rejecting attempt 4 and forged ordinals', async () => {
      const capabilities: CliProviderAdapter['capabilities'] = {
        text: true,
        closureTools: true,
        streaming: true,
        structuredOutput: true,
        vision: false,
        nativeImageInput: 'unsupported',
        toolIsolation: 'verified',
        dynamicTools: 'rebuild',
        roundLimit: 'host-tool-boundary',
        usage: 'turn',
        exactResume: true,
        outputTokenLimit: false,
        thinkingLevels: [],
      };
      let runAttemptCount = 0;
      const adapter: CliProviderAdapter = {
        protocol: 'antigravity-cli',
        capabilities,
        discover: async () => ({
          protocol: 'antigravity-cli',
          status: 'catalog',
          checkedAt: Date.now(),
          models: [],
        }),
        async runTurn() {
          runAttemptCount += 1;
          if (runAttemptCount <= 2) {
            throw new AntigravityAcpSilentError({
              code: 'cli-acp-network-issue',
              failureKind: 'acp-transport',
              stage: 'stream-eof',
              retryable: true,
            });
          }
          return { text: 'Committed summary on attempt 3', usageComplete: false };
        },
      };
      const fakePrepared = (): CliPreparedTurn => ({
        qualification: { ...capabilities, executableVersion: 'synthetic', executableArtifacts: [] },
        assertCurrent: async () => {},
        run: (input, cb) => adapter.runTurn(input, cb),
        close: async () => {},
      });
      let seq = 0;
      const services = {
        beginModelAttemptQueued: vi.fn(async () => ({ attemptId: `att-${++seq}` })),
        markAttemptDispatchingQueued: vi.fn(async () => {}),
        settleModelAttemptQueued: vi.fn(async () => {}),
        clearUnknownPresent: vi.fn(),
        recordExternalSummaryQueued: vi.fn(async () => {}),
      } as unknown as PiGatewayServices;

      const anchor = fakePrepared();
      const turn = new NativeExternalTurn(
        adapter,
        {
          protocol: 'antigravity-cli',
          executable: 'synthetic-agy.exe',
          keyId: 'k-acp',
          modelId: 'gemini-4-neon-xhigh',
          projectPath: root,
          sessionId: 'sess-summary-retry',
          requestId: 'req-summary-retry',
          mode: 'closure-tools',
          system: 'sys',
          messages: [],
          tools: [],
          maxRounds: 5,
          budget: {
            mode: 'cli-observed',
            deadlineMs: Date.now() + 60_000,
            maxVisibleRounds: 5,
            softTokenLimit: 100_000,
            reservationTokens: 1000,
          },
          signal: new AbortController().signal,
        },
        () => {},
        () => {},
        capabilities,
        undefined,
        undefined,
        undefined,
        anchor,
        async () => ({
          sessionId: `sess-sub-${seq}`,
          prepared: fakePrepared(),
          assertSource: async () => {},
          close: async () => {},
        }),
        undefined,
        { isCurrentOwner: () => true } as never,
      );

      // Seed a live generation record holding the valid prepared anchor (mirrors overflow compaction).
      const model = {
        api: 'openai-completions',
        provider: 'k-acp',
        id: 'gemini-4-neon-xhigh',
      } as never;
      const carrierModel = { provider: 'k-acp', modelId: 'gemini-4-neon-xhigh' } as const;
      const genCarrier: PiInvocationCarrier = {
        conversationId: '1',
        task: 'task-gen-1',
        phase: 'generation',
        attempt: 1,
        cutoff: '10',
        model: carrierModel,
      };
      // Directly verify forged ordinal attempt=2 with NO prior attempt fails closed:
      const prep = { prepareSummary: async () => async () => {} };
      const collectStream = async (carrier: PiInvocationCarrier, preparation = prep) => {
        const events: unknown[] = [];
        for await (const ev of turn.stream(
          model,
          [{ role: 'user', content: 'summarize', timestamp: Date.now() }],
          {},
          carrier,
          services,
          preparation,
        )) {
          events.push(ev);
        }
        return events.at(-1) as {
          type: string;
          reason?: string;
          error?: { errorMessage?: string };
          message?: { content: Array<{ type: string; text?: string }> };
        };
      };

      const forged = await collectStream({
        conversationId: '1',
        task: 'task-forged',
        phase: 'compaction-summary',
        attempt: 2,
        firstKept: '5',
        model: carrierModel,
      });
      expect(forged.type).toBe('error');
      expect(forged.error?.errorMessage).toBe('cli-native-summary-context-unqualified');

      // Now simulate an overflow turn: generation record is present with valid anchor, then compaction task retries 1 -> 2 -> 3.
      const readyMap = (
        turn as unknown as {
          ready: Map<
            string,
            {
              carrier: PiInvocationCarrier;
              invocation: {
                preparedAnchor: () => CliPreparedTurn;
                failureOutcome: () => undefined;
                close: () => Promise<void>;
                canCloseNormally: () => boolean;
                stop: () => void;
              };
            }
          >;
        }
      ).ready;
      readyMap.set('generation:task-gen-1', {
        carrier: genCarrier,
        invocation: {
          preparedAnchor: () => anchor,
          failureOutcome: () => undefined,
          close: async () => {},
          canCloseNormally: () => true,
          stop: () => {},
        },
      });
      (turn as unknown as { initialTaken: boolean }).initialTaken = true;

      const att1 = await collectStream({
        conversationId: '1',
        task: 'task-comp-1',
        phase: 'compaction-summary',
        attempt: 1,
        firstKept: '5',
        model: carrierModel,
      });
      expect(att1.type).toBe('error');
      expect(att1.error?.errorMessage).toContain('cli-acp-network-issue');

      const att2 = await collectStream({
        conversationId: '1',
        task: 'task-comp-1',
        phase: 'compaction-summary',
        attempt: 2,
        firstKept: '5',
        model: carrierModel,
      });
      expect(att2.type).toBe('error');
      expect(att2.error?.errorMessage).toContain('cli-acp-network-issue');

      const att3 = await collectStream({
        conversationId: '1',
        task: 'task-comp-1',
        phase: 'compaction-summary',
        attempt: 3,
        firstKept: '5',
        model: carrierModel,
      });
      expect(att3.type).toBe('done');
      expect(att3.message?.content).toEqual([
        { type: 'text', text: 'Committed summary on attempt 3' },
      ]);

      // Attempt 4 exceeds MAX_COMPACTION_SUMMARY_ATTEMPTS (3) AND prior summary already committed -> rejected.
      const att4 = await collectStream({
        conversationId: '1',
        task: 'task-comp-1',
        phase: 'compaction-summary',
        attempt: 4,
        firstKept: '5',
        model: carrierModel,
      });
      expect(att4.type).toBe('error');
      expect(att4.error?.errorMessage).toBe('cli-native-summary-context-unqualified');

      await turn.close();
    });

    it('auto-retries mid-turn (epoch > 0) disconnect before new output with zero duplicate tool calls, and fails cleanly when partial prose was emitted', async () => {
      const executable = path.join(root, 'synthetic-agy-epoch.exe');
      await fs.writeFile(executable, 'ACP_EPOCH_RETRY_BIN', { mode: 0o755 });
      const registry = createAgyBridgeRegistry({ warn: () => {} });
      const modelOptions: SessionConfigOption[] = [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'synthetic-model',
          options: [{ name: 'Synthetic', value: 'synthetic-model' }],
        },
      ];
      const askTool = {
        id: 'ask_author',
        description: 'Ask author',
        parametersJson: {
          type: 'object',
          properties: { question: { type: 'string' } },
          required: ['question'],
        },
      };

      const runMidTurnScenario = async (
        mode: 'recover-before-output' | 'fail-after-partial-prose',
      ) => {
        let promptCalls = 0;
        let askAuthorExecutions = 0;
        const wires: ReturnType<typeof acpMemoryWire>[] = [];
        const records: L3BridgeSessionRecord[] = [];
        const delays: number[] = [];
        const retries: ModelRetryStatusEvent[] = [];

        const adapter = createAntigravityAcpAdapter({
          registry: () => registry,
          homeRoot: path.join(root, `profiles-${mode}`),
          qualify: async () => ({
            toolIsolation: 'verified' as const,
            executableVersion: 'synthetic-test-only',
          }),
          retryDelaysMs: [0, 3_000, 5_000],
          retrySleep: async (ms) => {
            delays.push(ms);
          },
          observeBridge: (rec) => {
            if (!records.includes(rec)) records.push(rec);
          },
          prepareLaunch: async () => ({
            executable,
            sourceDigest: 'd'.repeat(64),
            assertCurrent: async () => {},
            configure: () => {},
            async start(opts) {
              const baseRoot =
                typeof opts === 'string'
                  ? opts
                  : (opts?.rootDir ?? path.join(root, `profiles-${mode}`));
              const runDir = path.join(baseRoot, `run-${wires.length}`);
              await fs.mkdir(runDir, { recursive: true });
              const app = acpAgent(
                async ({ params, client }) => {
                  promptCalls += 1;
                  if (promptCalls === 1) {
                    const rec = records.at(-1)!;
                    void rec.nativeDispatch!('ask-1', 'ask_author', {
                      question: 'Choose direction?',
                    }).catch(() => {});
                    return new Promise<{ stopReason: 'cancelled' }>((resolve) =>
                      setTimeout(() => resolve({ stopReason: 'cancelled' }), 40),
                    );
                  }
                  if (promptCalls === 2) {
                    if (mode === 'fail-after-partial-prose') {
                      await client.notify(methods.client.session.update, {
                        sessionId: params.sessionId,
                        update: {
                          sessionUpdate: 'agent_message_chunk',
                          content: { type: 'text', text: 'Already streamed half prose ' },
                        },
                      });
                    }
                    await client.notify(methods.client.session.update, {
                      sessionId: params.sessionId,
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        content: {
                          type: 'text',
                          text: '\n⚠ API error (attempt 2): Post "https://api": unexpected EOF\n',
                        },
                      },
                    });
                    return { stopReason: 'end_turn' };
                  }
                  await client.notify(methods.client.session.update, {
                    sessionId: params.sessionId,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'Epoch 1 recovered after disconnect.' },
                    },
                  });
                  return { stopReason: 'end_turn' };
                },
                {
                  newSession: () => ({
                    sessionId: `sess-${mode}-${wires.length}`,
                    configOptions: modelOptions,
                  }),
                },
              ).onRequest(methods.agent.session.setConfigOption, () => ({
                configOptions: modelOptions,
              }));
              const wire = acpMemoryWire(app);
              wires.push(wire);
              return {
                streams: wire.streams,
                workspace: {
                  runId: `r-${wires.length}`,
                  rootDir: baseRoot,
                  runDir,
                  geminiDir: path.join(runDir, 'gemini'),
                  cwdDir: runDir,
                  logFile: path.join(runDir, 'acp.log'),
                  markerFile: path.join(runDir, '.closure-agy-ephemeral'),
                  cleanup: async () => {
                    await fs.rm(runDir, { recursive: true, force: true });
                  },
                },
                close: async () => {
                  wire.connection.close();
                  await fs.rm(runDir, { recursive: true, force: true });
                },
              };
            },
            finishProcesses: async () => {},
            close: async () => {
              for (const w of wires) w.connection.close();
            },
          }),
        });

        const input = acpInput({
          executable,
          projectPath: root,
          sessionId: `sess-midturn-${mode}`,
          mode: 'closure-tools',
          tools: [askTool],
        });
        const prepared = await adapter.prepareTurn!({
          protocol: input.protocol,
          executable,
          configRef: input.configRef,
          modelId: input.modelId,
        });
        const cb = makeCallbacks({
          onInputMediaAccess: vi.fn(async () => {}),
          onRetry: (ev) => retries.push(ev),
          onAssistant: vi.fn(async (batch) => {
            askAuthorExecutions += 1;
            return batch.toolCalls.map((tc: { id: string }) => ({
              id: tc.id,
              output: 'Author picked A',
              isError: false,
            }));
          }),
        });
        const retire = registerNativeReleaseValidation(prepared, input, cb, async () => {});
        const unbind = bindPreparedReleaseValidation(prepared, prepared, input, cb);
        try {
          const result = await prepared.run(input, cb);
          return { result, promptCalls, askAuthorExecutions, delays, retries };
        } finally {
          unbind();
          retire();
          await prepared.close();
        }
      };

      const recovered = await runMidTurnScenario('recover-before-output');
      expect(recovered.result.text).toBe('Epoch 1 recovered after disconnect.');
      expect(recovered.askAuthorExecutions).toBe(1); // Zero duplicate tool execution!
      expect(recovered.promptCalls).toBe(3);
      expect(recovered.delays).toEqual([0]);
      expect(recovered.retries.some((r) => r.reasonCode === 'acp-network')).toBe(true);

      await expect(runMidTurnScenario('fail-after-partial-prose')).rejects.toMatchObject({
        name: 'AntigravityAcpSilentError',
        code: 'cli-acp-network-issue',
        stage: 'stream-eof',
      });
    });
  });

  describe('4. Overflow pi.compaction live progress projection (hostToolsAndProjection)', () => {
    it('emits compaction start (0), compaction retry (model_retry), compaction finish (N >= 1), and clears cleanly on abort/error (-1)', async () => {
      let pushWatch!: (call: {
        kind: 'value';
        value: { entries: unknown[]; docs: Record<string, unknown> };
      }) => Promise<void>;
      const watchHandle = {
        value: { entries: [], before: 10, docs: {} },
        start(
          cb: (call: {
            kind: 'value';
            value: { entries: unknown[]; docs: Record<string, unknown> };
          }) => Promise<void>,
        ) {
          pushWatch = cb;
        },
        stop: vi.fn(async () => {}),
      };
      const host = {
        context: {},
        occurrenceByCall: new Map(),
        runtime: {
          harness: {
            conversation: async () => ({
              watch: async () => watchHandle,
            }),
          },
          adapter: {
            get: async () => ({ source_entry_ids_json: JSON.stringify(['1', '2', '3', '4']) }),
          },
        },
      };
      const module = createHostToolsAndProjection({
        kernel: {
          actor: 'test',
          assertProject: () => {},
          characterGraphLifetime: {},
          documentToolDeliveries: new Map(),
          enhancedPreflightChecks: new Map(),
          enhancedPreflightConversations: new Map(),
          ensureHost: async () => host,
          exactOperationBindingInTx: () => {},
          externalTurns: new Map(),
          late: {},
          log: () => {},
          mutable: {},
          now: () => 1_000_000,
          operationBinders: new Map(),
          options: {},
          projectPath: 'C:/synthetic',
          readOneShotOriginInTx: () => {},
          researchWriterScope: {},
          sourceValidators: new Map(),
          toolOriginalRequests: new Map(),
          workbenchCheckpoints: new Map(),
        } as never,
        enhanced: {
          captureOriginalRequestBookend: () => {},
          chapterRecord: () => {},
          enhancedConversationIntakes: new Map(),
          enhancedConversationService: async () => ({
            readConversationVisibility: async () => ({}),
          }),
          enhancedSolverVisibility: () => {},
          isNativeSafetyRefusalAssistantMessage: () => false,
          readConfiguredOriginInTx: () => {},
          runOperationTool: async () => {},
          safetyRefusalFallbackConversations: new Set(),
        } as never,
      });

      const events: PiNativeTurnEvent[] = [];
      const retries: ModelRetryStatusEvent[] = [];
      const projection = await runWithModelRetryObserver(
        { scope: 'chat', targetId: 'conv-1', onRetry: (r) => retries.push(r) },
        async () => {
          const p = module.startProjection(host as never, '1', (ev) => events.push(ev));
          await p.ready;
          return p;
        },
      );

      // 1. Overflow compaction starts -> emits { kind: 'compaction', compactedCount: 0 }
      const liveStart: LiveState = {
        compactions: [{ taskId: 77 as never, trigger: 'overflow', blocking: true, attempt: 1 }],
      };
      await pushWatch({ kind: 'value', value: { entries: [], docs: { 'pi.live': liveStart } } });
      expect(events).toEqual([{ kind: 'compaction', compactedCount: 0 }]);

      // 2. Compaction hits EOF and enters retry backoff -> emits model_retry
      const liveRetry: LiveState = {
        compactions: [
          {
            taskId: 77 as never,
            trigger: 'overflow',
            blocking: true,
            attempt: 1,
            retry: {
              from: 1_000_000,
              at: 1_003_000,
              error: 'cli-acp-network-issue: unexpected EOF',
            },
          },
        ],
      };
      await runWithModelRetryObserver(
        { scope: 'chat', targetId: 'conv-1', onRetry: (r) => retries.push(r) },
        () => pushWatch({ kind: 'value', value: { entries: [], docs: { 'pi.live': liveRetry } } }),
      );
      expect(
        events.some((e) => e.kind === 'model_retry' && e.retry.reasonCode === 'acp-network'),
      ).toBe(true);
      expect(retries.some((r) => r.reasonCode === 'acp-network' && r.delayMs === 3000)).toBe(true);

      // 3. Compaction commits pi.compaction entry -> emits { kind: 'compaction', compactedCount: 4 }
      await pushWatch({
        kind: 'value',
        value: {
          entries: [
            {
              id: 11,
              kind: 'pi.compaction',
              model: [{ role: 'user', content: '<summary>ok</summary>' }],
            },
          ],
          docs: { 'pi.live': {} },
        },
      });
      expect(events.at(-1)).toEqual({ kind: 'compaction', compactedCount: 4 });

      // 4. Second compaction starts then aborts/errors without committing -> clears with compactedCount: -1
      await pushWatch({
        kind: 'value',
        value: {
          entries: [],
          docs: {
            'pi.live': {
              compactions: [
                { taskId: 78 as never, trigger: 'overflow', blocking: true, attempt: 1 },
              ],
            },
          },
        },
      });
      expect(events.at(-1)).toEqual({ kind: 'compaction', compactedCount: 0 });
      await pushWatch({ kind: 'value', value: { entries: [], docs: { 'pi.live': {} } } });
      expect(events.at(-1)).toEqual({ kind: 'compaction', compactedCount: -1 });

      await projection.stop();
    });

    it('emits context overflow on NativeExternalTurn invocationIndex > 0 when a later generation invocation hits AntigravityAcpInputTransferError', async () => {
      const capabilities: CliProviderAdapter['capabilities'] = {
        text: true,
        closureTools: true,
        streaming: true,
        structuredOutput: true,
        vision: false,
        nativeImageInput: 'unsupported',
        toolIsolation: 'verified',
        dynamicTools: 'rebuild',
        roundLimit: 'host-tool-boundary',
        usage: 'turn',
        exactResume: true,
        outputTokenLimit: false,
        thinkingLevels: [],
      };
      let callIdx = 0;
      const adapter: CliProviderAdapter = {
        protocol: 'antigravity-cli',
        capabilities,
        discover: async () => ({
          protocol: 'antigravity-cli',
          status: 'catalog',
          checkedAt: Date.now(),
          models: [],
        }),
        async runTurn(_input, cb) {
          callIdx += 1;
          await cb.onAssistant({
            id: `batch-${callIdx}`,
            boundary: 'tool-boundary',
            text: '',
            toolCalls: [{ id: `tc-${callIdx}`, name: 'read_chapters', arguments: {} }],
          });
          throw new AntigravityAcpInputTransferError(240_000);
        },
      };
      const fakePrepared = (): CliPreparedTurn => ({
        qualification: { ...capabilities, executableVersion: 'synthetic', executableArtifacts: [] },
        assertCurrent: async () => {},
        run: (input, cb) => adapter.runTurn(input, cb),
        close: async () => {},
      });
      let seq = 0;
      const services = {
        beginModelAttemptQueued: vi.fn(async () => ({ attemptId: `att-ov-${++seq}` })),
        markAttemptDispatchingQueued: vi.fn(async () => {}),
        settleModelAttemptQueued: vi.fn(async () => {}),
        clearUnknownPresent: vi.fn(),
        recordExternalSummaryQueued: vi.fn(async () => {}),
        assertExternalContinuation: vi.fn(async () => {}),
      } as unknown as PiGatewayServices;
      const readToolSpec = {
        id: 'read_chapters',
        description: 'Read chapters',
        parametersJson: { type: 'object', properties: {} },
      };
      const toolResultMsg = {
        role: 'toolResult' as const,
        toolCallId: 'tc-1',
        toolName: 'read_chapters',
        content: [{ type: 'text' as const, text: 'tool-validation-error' }],
        isError: true,
        timestamp: 1_000_000,
      };
      const turn = new NativeExternalTurn(
        adapter,
        {
          protocol: 'antigravity-cli',
          executable: 'synthetic-agy.exe',
          keyId: 'k-acp',
          modelId: 'gemini-4-neon-xhigh',
          projectPath: 'C:/synthetic',
          sessionId: 'sess-inv1-overflow',
          requestId: 'req-inv1-overflow',
          mode: 'closure-tools',
          system: 'sys',
          messages: [],
          tools: [readToolSpec],
          maxRounds: 5,
          budget: {
            mode: 'cli-observed',
            deadlineMs: Date.now() + 60_000,
            maxVisibleRounds: 5,
            softTokenLimit: 100_000,
            reservationTokens: 1000,
          },
          signal: new AbortController().signal,
        },
        () => {},
        () => {},
        capabilities,
        undefined,
        undefined,
        undefined,
        fakePrepared(),
        async () => ({
          sessionId: `sess-sub-${seq}`,
          prepared: fakePrepared(),
          assertSource: async () => {},
          close: async () => {},
        }),
        undefined,
        {
          isCurrentOwner: () => true,
          assertToolSource: async () => {},
          readToolResults: async () => [{ message: toolResultMsg }],
        } as never,
      );
      const model = {
        api: 'openai-completions',
        provider: 'k-acp',
        id: 'gemini-4-neon-xhigh',
      } as never;
      const carrierModel = { provider: 'k-acp', modelId: 'gemini-4-neon-xhigh' } as const;
      const piTools = [
        {
          name: 'read_chapters',
          description: 'Read chapters',
          parameters: { type: 'object', properties: {} } as never,
        },
      ];
      const collect = async (carrier: PiInvocationCarrier) => {
        const events: unknown[] = [];
        for await (const ev of turn.stream(
          model,
          [{ role: 'user', content: 'turn', timestamp: Date.now() }],
          {},
          carrier,
          services,
          { tools: piTools, prepareSummary: async () => async () => {} },
        )) {
          events.push(ev);
        }
        return events.at(-1) as {
          type: string;
          reason?: string;
          message?: unknown;
          error?: { errorMessage?: string };
        };
      };
      // Invocation 0 yields a tool call (advancing invocationIndex to 1).
      const inv0 = await collect({
        conversationId: '1',
        task: 'task-gen-inv0',
        phase: 'generation',
        attempt: 1,
        cutoff: '10',
        model: carrierModel,
      });
      expect(inv0.type, JSON.stringify(inv0)).toBe('done');
      // Invocation 1 (> 0) on the same generation task feeds the tool result, adapter throws
      // AntigravityAcpInputTransferError -> must emit context overflow (`request_too_large: cli-acp-input-transfer-unqualified`)!
      const events1: unknown[] = [];
      for await (const ev of turn.stream(
        model,
        [
          { role: 'user', content: 'turn', timestamp: Date.now() },
          inv0.message as never,
          toolResultMsg,
        ],
        {},
        {
          conversationId: '1',
          task: 'task-gen-inv0',
          phase: 'generation',
          attempt: 1,
          cutoff: '12',
          model: carrierModel,
        },
        services,
        { tools: piTools, prepareSummary: async () => async () => {} },
      )) {
        events1.push(ev);
      }
      const inv1 = events1.at(-1) as {
        type: string;
        error?: { errorMessage?: string };
      };
      expect(inv1.type).toBe('error');
      expect(inv1.error?.errorMessage).toContain('request_too_large');
      expect(inv1.error?.errorMessage).toContain('cli-acp-input-transfer-unqualified');
    });
  });
});
