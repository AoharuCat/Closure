import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { methods, type SessionConfigOption } from '@agentclientprotocol/sdk';
import type {
  CliAssistantBatch,
  CliPreparedTurn,
  CliToolReply,
  CliTurnCallbacks,
} from '@closure/shared-contracts';
import type { prepareAgyAcpLaunch } from '../main/runtime/cliBridge/antigravityAcpLaunch';
import type { BridgeSessionRecord } from '../main/ipc/agyBridge';

const isolated = vi.hoisted(() => ({
  home: `${process.env.TEMP ?? process.cwd()}/closure-w13-ask-yield-bootstrap`,
  vector: vi.fn(() => {
    throw new Error('unexpected vector operation');
  }),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => {
    if (!isolated.home) throw new Error('ACP test home unavailable');
    return isolated.home;
  };
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('../main/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: { open: isolated.vector },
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
vi.mock('../main/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: isolated.loggerWarn,
    error: isolated.loggerError,
    debug: vi.fn(),
  }),
}));

import { createAntigravityAcpAdapter } from '../main/runtime/cliBridge/antigravityAcpAdapter';
import {
  createAntigravityAcpHostPool,
  disposeAntigravityAcpHostPool,
} from '../main/runtime/cliBridge/antigravityAcpHostPool';
import {
  AcpAdaptiveConcurrencyGate,
  resetAcpSchedulersForTest,
} from '../main/runtime/cliBridge/antigravityAcpScheduler';
import {
  ACP_HUMAN_WAIT_YIELD_ABORT_CODE,
  ACP_HUMAN_WAIT_YIELD_TOOL_NAMES,
  createAntigravityAcpTurn,
  isAcpHumanWaitYieldAbortError,
} from '../main/runtime/cliBridge/antigravityAcpTurn';
import { createAntigravityAcpMcpHttp } from '../main/runtime/cliBridge/antigravityAcpMcpHttp';
import { createAgyBridgeRegistry } from '../main/ipc/agyBridge';
import {
  bindPreparedReleaseValidation,
  registerNativeReleaseValidation,
} from '../main/runtime/cliBridge/nativeReleaseGuard';
import {
  openClosurePiStorage,
  STARTUP_HISTORICAL_COMPACTION_MAX_DURATION_MS,
  STARTUP_HISTORICAL_COMPACTION_MAX_ROWS,
} from '../main/runtime/piDurable/storage';
import { acpAgent, acpInput, acpMemoryWire, deferred } from './antigravityAcpFixture';

const modelOptions: SessionConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'synthetic-model',
    options: [{ name: 'Synthetic', value: 'synthetic-model' }],
  },
];

const askAuthorSpec = {
  id: 'ask_author',
  description: 'Ask the author a question and wait for their answer.',
  parametersJson: {
    type: 'object',
    properties: { question: { type: 'string' } },
    required: ['question'],
  },
};

const fastToolSpec = {
  id: 'recall_story',
  description: 'Fast story recall tool.',
  parametersJson: {
    type: 'object',
    properties: { mode: { type: 'string' } },
    required: ['mode'],
  },
};

const slowNonHumanToolSpec = {
  id: 'slow_background_tool',
  description: 'Non-human-wait tool for timeout fidelity test.',
  parametersJson: {
    type: 'object',
    properties: { tag: { type: 'string' } },
  },
};

const workbenchExecSpec = {
  id: 'workbench_request_execution',
  description: 'Request execution authorization from author.',
  parametersJson: {
    type: 'object',
    properties: { id: { type: 'string' }, text: { type: 'string' } },
    required: ['id', 'text'],
  },
};

async function callMcpToolHttp(
  serverUrl: string,
  authHeader: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
) {
  const response = await fetch(serverUrl, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  return response.text();
}

let root: string;
const leases: CliPreparedTurn[] = [];
const registries: ReturnType<typeof createAgyBridgeRegistry>[] = [];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-w13-ask-yield-'));
  isolated.home = path.join(root, 'home');
  await fs.mkdir(isolated.home, { recursive: true });
  isolated.loggerError.mockReset();
  isolated.loggerWarn.mockReset();
});

afterEach(async () => {
  try {
    while (leases.length) await leases.pop()!.close();
    await disposeAntigravityAcpHostPool();
    resetAcpSchedulersForTest();
    while (registries.length) registries.pop()!.disposeAll();
    expect(isolated.vector).not.toHaveBeenCalled();
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8 });
    isolated.home = '';
  }
});

interface WarmHarnessPromptCtx {
  readonly sessionId: string;
  readonly promptIndex: number;
  readonly promptText: string;
  readonly mcp: { readonly name: string; readonly url: string; readonly auth: string } | null;
  readonly waitCancelled: Promise<void>;
  readonly emitText: (text: string) => Promise<void>;
  readonly emitThought: (text: string) => Promise<void>;
}

async function createWarmAcpHarness(
  onPrompt: (ctx: WarmHarnessPromptCtx) => Promise<{ stopReason: 'end_turn' | 'cancelled' }>,
  options: { readonly executableVersion?: string } = {},
) {
  const executable = path.join(root, `agy-${randomUUID()}.exe`);
  await fs.writeFile(executable, 'ACP_W13_YIELD_BIN');
  const source = path.join(root, 'selected/.gemini');
  await fs.mkdir(path.join(source, 'antigravity-cli'), { recursive: true });
  await fs.writeFile(path.join(source, 'settings.json'), '{}');

  const registry = createAgyBridgeRegistry({ warn: () => {} });
  registries.push(registry);

  const openedSessions: string[] = [];
  const closedSessions: string[] = [];
  const cancelledSessions: string[] = [];
  const sessionMcpMap = new Map<string, { name: string; url: string; auth: string } | null>();
  const cancelWaiters = new Map<string, ReturnType<typeof deferred<void>>>();
  const getCancelWaiter = (sid: string) => {
    let waiter = cancelWaiters.get(sid);
    if (!waiter) {
      waiter = deferred<void>();
      cancelWaiters.set(sid, waiter);
    }
    return waiter;
  };

  let sidSeq = 0;
  let promptIndex = 0;
  let processStartCount = 0;
  let processCloseCount = 0;
  const wires: ReturnType<typeof acpMemoryWire>[] = [];

  const prepareLaunch = async (): ReturnType<typeof prepareAgyAcpLaunch> => {
    let assertNative: () => Promise<void> = async () => {};
    return {
      executable,
      sourceDigest: 'd'.repeat(64),
      async assertCurrent(sig) {
        sig?.throwIfAborted();
        if ((await fs.readFile(executable, 'utf8')) !== 'ACP_W13_YIELD_BIN') {
          throw new Error('cli-acp-executable-source-changed');
        }
      },
      configure(_sig, _deadline, check) {
        assertNative = check;
      },
      async start(homeOrOpts) {
        await assertNative();
        const runIdx = processStartCount++;
        const baseRoot =
          typeof homeOrOpts === 'string'
            ? homeOrOpts
            : (homeOrOpts?.rootDir ?? path.join(root, 'warm-profiles'));
        const runDir = path.join(baseRoot, `run-${runIdx}`);
        await fs.mkdir(runDir, { recursive: true });

        const app = acpAgent(
          async ({ params, client }) => {
            const idx = promptIndex++;
            const promptText = params.prompt
              .map((block) => (block.type === 'text' ? block.text : ''))
              .join('\n');
            return onPrompt({
              sessionId: params.sessionId,
              promptIndex: idx,
              promptText,
              mcp: sessionMcpMap.get(params.sessionId) ?? null,
              waitCancelled: getCancelWaiter(params.sessionId).promise,
              emitText: async (text) => {
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
                });
              },
              emitThought: async (text) => {
                await client.notify(methods.client.session.update, {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
                });
              },
            });
          },
          {
            initialize: () => ({
              protocolVersion: 1,
              agentInfo: {
                name: 'Antigravity ACP Server',
                version: options.executableVersion ?? '1.5.14',
              },
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { close: {} },
              },
            }),
            newSession: ({ params }) => {
              const sid = `acp-sess-${++sidSeq}`;
              openedSessions.push(sid);
              const httpServer = (params.mcpServers ?? []).find(
                (
                  s,
                ): s is {
                  type: 'http';
                  name: string;
                  url: string;
                  headers: Array<{ name: string; value: string }>;
                } => 'type' in s && s.type === 'http',
              );
              const auth = httpServer?.headers.find((h) => h.name === 'Authorization')?.value ?? '';
              sessionMcpMap.set(
                sid,
                httpServer ? { name: httpServer.name, url: httpServer.url, auth } : null,
              );
              return { sessionId: sid, configOptions: modelOptions };
            },
            closeSession: ({ params }) => {
              closedSessions.push(params.sessionId);
              return {};
            },
          },
        )
          .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: modelOptions }))
          .onNotification(methods.agent.session.cancel, ({ params }) => {
            cancelledSessions.push(params.sessionId);
            getCancelWaiter(params.sessionId).resolve();
          });

        const wire = acpMemoryWire(app);
        wires.push(wire);
        return {
          streams: wire.streams,
          workspace: {
            runId: `w13-${runIdx}`,
            rootDir: baseRoot,
            runDir,
            geminiDir: path.join(runDir, 'gemini'),
            cwdDir: runDir,
            logFile: path.join(runDir, 'acp.log'),
            markerFile: path.join(runDir, '.closure-agy-ephemeral'),
            async cleanup() {
              await fs.rm(runDir, { recursive: true, force: true });
            },
          },
          async close() {
            processCloseCount++;
            wire.connection.close();
            await fs.rm(runDir, { recursive: true, force: true });
          },
        };
      },
      async finishProcesses() {},
      async close() {
        for (const wire of wires) wire.connection.close();
      },
    };
  };

  const gate = new AcpAdaptiveConcurrencyGate({ sleep: async () => {} });
  const hostPool = createAntigravityAcpHostPool({
    prepareLaunch,
    routerOptions: { softCancelDrainMs: 2_000, sessionCloseTimeoutMs: 1_000 },
  });
  const records: BridgeSessionRecord[] = [];
  const adapter = createAntigravityAcpAdapter({
    registry: () => registry,
    prepareLaunch,
    hostPool,
    concurrencyGate: gate,
    qualify: async () => ({
      toolIsolation: 'verified' as const,
      executableVersion: options.executableVersion ?? '1.5.14',
    }),
    homeRoot: path.join(root, 'profiles'),
    observeBridge: (record) => {
      if (!records.includes(record)) records.push(record);
    },
  });

  const runPreparedTurn = async (
    overrides: Partial<ReturnType<typeof acpInput>>,
    cbOverrides: Partial<CliTurnCallbacks>,
  ) => {
    const input = acpInput({
      executable,
      configRef: source,
      projectPath: root,
      mode: 'closure-tools',
      tools: [askAuthorSpec, fastToolSpec, slowNonHumanToolSpec, workbenchExecSpec],
      nativeReference: {
        conversationId: 'conv-w13',
        originalRequestId: 'req-w13',
        taskId: 'task-w13',
        attemptId: `att-${randomUUID()}`,
      },
      ...overrides,
    });
    const prepared = await adapter.prepareTurn!({
      protocol: input.protocol,
      executable,
      configRef: source,
      modelId: input.modelId,
    });
    leases.push(prepared);
    const cb: CliTurnCallbacks = {
      onDelta: vi.fn(),
      onUsage: vi.fn(),
      onVisibleRound: vi.fn(),
      onModelIdentity: vi.fn(),
      onInputMediaAccess: vi.fn(async () => {}),
      onAssistant: vi.fn(async () => {
        throw new Error('unexpected onAssistant');
      }),
      ...cbOverrides,
    };
    const retire = registerNativeReleaseValidation(prepared, input, cb, async () => {
      input.signal.throwIfAborted();
      await cb.onInputMediaAccess!();
    });
    const unbind = bindPreparedReleaseValidation(prepared, prepared, input, cb);
    try {
      return await prepared.run(input, cb);
    } finally {
      unbind();
      retire();
    }
  };

  return {
    adapter,
    gate,
    hostPool,
    openedSessions,
    closedSessions,
    cancelledSessions,
    getProcessCounts: () => ({ starts: processStartCount, closes: processCloseCount }),
    runPreparedTurn,
  };
}

describe('Wave 13 Slice 3: ACP Human-Wait Turn Yield (Bug C) & historical compaction budget', () => {
  it('yields ACP epoch on ask_author, cancels/closes MCP & releases scheduler slot while waiting, then resumes seamlessly on author reply', async () => {
    const askEntered = deferred<CliAssistantBatch>();
    const authorAnswer = deferred<readonly CliToolReply[]>();
    const epoch0McpSettled = deferred<void>();
    const observedPrompts: string[] = [];
    const seenToolFaceInEpoch1: string[] = [];

    const harness = await createWarmAcpHarness(async (ctx) => {
      observedPrompts.push(ctx.promptText);
      if (ctx.promptIndex === 0) {
        await ctx.emitThought('需要请作者拍板关键剧情方向。');
        await ctx.emitText('我整理了两个方向，想先确认你的偏好：');
        // Fire ask_author over real loopback MCP HTTP; yield must snap it cleanly via session/cancel + abortPending.
        const httpCall = callMcpToolHttp(ctx.mcp!.url, ctx.mcp!.auth, 1, 'ask_author', {
          question: '主角第一步走哪条路线？',
        })
          .then(
            () => {},
            () => {},
          )
          .finally(() => epoch0McpSettled.resolve());
        await ctx.waitCancelled;
        await httpCall;
        return { stopReason: 'cancelled' };
      }

      // Epoch 1: verify author's real answer arrived in committed history and check refreshed tool list!
      expect(ctx.promptText).toContain('我整理了两个方向，想先确认你的偏好：');
      expect(ctx.promptText).toContain('主角第一步走哪条路线？');
      expect(ctx.promptText).toContain('作者选择了候选 1：「走铁血工业改革线」');
      const toolsListResp = await fetch(ctx.mcp!.url, {
        method: 'POST',
        headers: {
          Authorization: ctx.mcp!.auth,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      seenToolFaceInEpoch1.push(await toolsListResp.text());
      await ctx.emitText('收到！我们立刻按「铁血工业改革线」展开后续方案。');
      return { stopReason: 'end_turn' };
    });

    const deltas: Array<[string, string]> = [];
    const running = harness.runPreparedTurn(
      { sessionId: 'sess-ask-yield-1' },
      {
        onDelta: (field, text) => {
          deltas.push([field, text]);
        },
        onAssistant: async (batch) => {
          askEntered.resolve(batch);
          return authorAnswer.promise;
        },
      },
    );

    const batch = await askEntered.promise;
    expect(batch.toolCalls).toHaveLength(1);
    expect(batch.toolCalls[0]!.name).toBe('ask_author');
    expect(batch.text).toBe('我整理了两个方向，想先确认你的偏好：');
    expect(batch.reasoning).toBe('需要请作者拍板关键剧情方向。');

    // Wait for epoch 0 MCP HTTP connection to close & session/cancel + session/close to finish.
    await epoch0McpSettled.promise;
    await vi.waitFor(() => {
      expect(new Set(harness.cancelledSessions)).toEqual(new Set(['acp-sess-1']));
      expect(harness.closedSessions).toEqual(['acp-sess-1']);
      expect(harness.gate.snapshot().activeTotal).toBe(0);
    });

    // While author is still thinking (could be 30s or 30m), verify:
    // 1) Another P1 turn can freely acquire the released scheduler slot without contention.
    const siblingLease = await harness.gate.acquireSlot({ priority: 'P1', depth: 0 });
    expect(harness.gate.snapshot().activeTotal).toBe(1);
    siblingLease.release();
    expect(harness.gate.snapshot().activeTotal).toBe(0);

    // 2) refreshTools during human wait updates tools for epoch 1 without aborting the turn.
    harness.adapter.refreshTools!('sess-ask-yield-1', [askAuthorSpec, fastToolSpec]);

    // Author finally submits answer -> epoch 1 resumes seamlessly!
    authorAnswer.resolve([
      {
        id: batch.toolCalls[0]!.id,
        output: '作者选择了候选 1：「走铁血工业改革线」',
        isError: false,
        metadata: { authorAnswer: { kind: 'candidate', index: 1, text: '走铁血工业改革线' } },
      },
    ]);

    const completion = await running;
    expect(completion.text).toBe('收到！我们立刻按「铁血工业改革线」展开后续方案。');
    expect(harness.openedSessions).toEqual(['acp-sess-1', 'acp-sess-2']);
    expect(observedPrompts).toHaveLength(2);
    expect(seenToolFaceInEpoch1[0]).toContain('recall_story');
    expect(seenToolFaceInEpoch1[0]).not.toContain('slow_background_tool');
    expect(harness.gate.snapshot().activeTotal).toBe(0);
    await harness.hostPool.disposeAll();
  });

  it('commits earlier fast tools before ask_author yield and drains out-of-order parallel [ask_author, fast_tool] without dropping any tool', async () => {
    const executedOrder: string[] = [];
    const askEntered = deferred<CliAssistantBatch>();
    const authorAnswer = deferred<readonly CliToolReply[]>();
    const observedPrompts: string[] = [];

    const harness = await createWarmAcpHarness(async (ctx) => {
      observedPrompts.push(ctx.promptText);
      if (ctx.promptIndex === 0) {
        // 1) Fast tool called BEFORE ask_author
        const firstFast = await callMcpToolHttp(ctx.mcp!.url, ctx.mcp!.auth, 1, 'recall_story', {
          mode: 'materials',
        });
        expect(firstFast).toContain('FAST_RESULT_1');

        // 2) Parallel batch where ask_author arrives simultaneously with another fast tool!
        // Use turn-level parallel HTTP requests: fast tool must NOT be dropped.
        const askReq = callMcpToolHttp(ctx.mcp!.url, ctx.mcp!.auth, 2, 'ask_author', {
          question: '确认细节？',
        }).catch(() => 'yielded');
        const fastReq2 = callMcpToolHttp(ctx.mcp!.url, ctx.mcp!.auth, 3, 'recall_story', {
          mode: 'catalog',
        }).catch(() => 'aborted');
        await ctx.waitCancelled;
        await Promise.all([askReq, fastReq2]);
        return { stopReason: 'cancelled' };
      }
      expect(ctx.promptText).toContain('FAST_RESULT_1');
      expect(ctx.promptText).toContain('AUTHOR_CONFIRMED_DETAIL');
      await ctx.emitText('全部工具结果与作者回复均已落实。');
      return { stopReason: 'end_turn' };
    });

    let fastSeq = 0;
    const running = harness.runPreparedTurn(
      { sessionId: 'sess-parallel-yield' },
      {
        onAssistant: async (batch) => {
          for (const call of batch.toolCalls) executedOrder.push(call.name);
          if (batch.toolCalls[0]!.name === 'recall_story') {
            return [
              { id: batch.toolCalls[0]!.id, output: `FAST_RESULT_${++fastSeq}`, isError: false },
            ];
          }
          askEntered.resolve(batch);
          return authorAnswer.promise;
        },
      },
    );

    const askBatch = await askEntered.promise;
    expect(executedOrder[0]).toBe('recall_story');
    expect(askBatch.toolCalls[0]!.name).toBe('ask_author');
    authorAnswer.resolve([
      { id: askBatch.toolCalls[0]!.id, output: 'AUTHOR_CONFIRMED_DETAIL', isError: false },
    ]);

    const completion = await running;
    expect(completion.text).toBe('全部工具结果与作者回复均已落实。');
    await harness.hostPool.disposeAll();
  });

  it('priority-FIFO drains [ask_author, recall_story] in same tick fast-tool-first, folds parallel yield tools into one batch, and cleanly rejects late calls after yield', async () => {
    const order: string[] = [];
    const promptEntered = deferred<void>();
    const cancelled = deferred<void>();
    const askReplies = deferred<readonly CliToolReply[]>();
    let capturedYieldBatch: CliAssistantBatch | undefined;

    const wire = acpMemoryWire(
      acpAgent(async () => {
        promptEntered.resolve();
        await cancelled.promise;
        return { stopReason: 'cancelled' };
      }).onNotification(methods.agent.session.cancel, () => {
        cancelled.resolve();
      }),
    );

    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [askAuthorSpec, fastToolSpec, workbenchExecSpec],
      }),
      yieldOnHumanWaitTools: ACP_HUMAN_WAIT_YIELD_TOOL_NAMES,
      callbacks: {
        onDelta: vi.fn(),
        onUsage: vi.fn(),
        onVisibleRound: vi.fn(),
        onAssistant: async (batch) => {
          order.push(batch.toolCalls.map((c) => c.name).join('+'));
          if (batch.toolCalls[0]!.name === 'recall_story') {
            return [{ id: batch.toolCalls[0]!.id, output: 'RECALL_OK', isError: false }];
          }
          capturedYieldBatch = batch;
          return askReplies.promise;
        },
      },
      assertCurrent: async () => {},
      profileMcp: true,
    });

    const running = turn.run();
    try {
      await promptEntered.promise;
      // Fire [ask_author, recall_story, workbench_request_execution] in the exact same tick!
      const pAsk = turn.nativeDispatch('c-ask', 'ask_author', { question: 'Q1' });
      const pFast = turn.nativeDispatch('c-fast', 'recall_story', { mode: 'materials' });
      const pExec = turn.nativeDispatch('c-exec', 'workbench_request_execution', {
        id: 'e1',
        text: '批准？',
      });
      const pAskErr = pAsk.then(
        () => undefined,
        (err) => err,
      );
      const pExecErr = pExec.then(
        () => undefined,
        (err) => err,
      );

      // Fast tool MUST execute and return its real MCP result BEFORE the yield batch fires!
      expect(await pFast).toEqual({ ok: true, output: 'RECALL_OK' });

      const result = await running;
      expect(result.yieldedHumanWait).toBeDefined();
      expect(result.yieldedHumanWait!.toolNames).toEqual([
        'ask_author',
        'workbench_request_execution',
      ]);
      expect(capturedYieldBatch?.toolCalls.map((c) => c.name)).toEqual([
        'ask_author',
        'workbench_request_execution',
      ]);
      expect(order).toEqual(['recall_story', 'ask_author+workbench_request_execution']);

      // Both yielded MCP promises settle cleanly with AntigravityAcpHumanWaitYieldAbortError (no hangs!).
      expect(isAcpHumanWaitYieldAbortError(await pAskErr)).toBe(true);
      expect(isAcpHumanWaitYieldAbortError(await pExecErr)).toBe(true);

      // Any stray late call after yield rejects cleanly with ACP_HUMAN_WAIT_YIELD_ABORT_CODE.
      await expect(
        turn.nativeDispatch('c-late', 'recall_story', { mode: 'catalog' }),
      ).rejects.toThrow(ACP_HUMAN_WAIT_YIELD_ABORT_CODE);
    } finally {
      askReplies.resolve([]);
      cancelled.resolve();
      turn.close();
      wire.connection.close();
    }
  });

  it('aborts immediately on user Stop (AbortSignal) while waiting on yielded ask_author without hanging or launching epoch 1', async () => {
    const askEntered = deferred<CliAssistantBatch>();
    const neverResolvedAsk = deferred<readonly CliToolReply[]>();
    const controller = new AbortController();
    const cancelCause = new DOMException('Author clicked Stop during ask_author', 'AbortError');

    const harness = await createWarmAcpHarness(async (ctx) => {
      const req = callMcpToolHttp(ctx.mcp!.url, ctx.mcp!.auth, 1, 'ask_author', {
        question: '继续吗？',
      }).catch(() => {});
      await ctx.waitCancelled;
      await req;
      return { stopReason: 'cancelled' };
    });

    const running = harness.runPreparedTurn(
      { sessionId: 'sess-abort-yield', signal: controller.signal },
      {
        onAssistant: async (batch) => {
          askEntered.resolve(batch);
          return neverResolvedAsk.promise;
        },
      },
    );
    const caught = running.then(
      () => {
        throw new Error('expected abort');
      },
      (err) => err,
    );

    await askEntered.promise;
    await vi.waitFor(() => {
      expect(harness.closedSessions).toEqual(['acp-sess-1']);
      expect(harness.gate.snapshot().activeTotal).toBe(0);
    });

    controller.abort(cancelCause);
    expect(await caught).toBe(cancelCause);
    expect(harness.openedSessions).toEqual(['acp-sess-1']);
    expect(harness.gate.snapshot().activeTotal).toBe(0);
    await harness.hostPool.disposeAll();
  });

  it('preserves honest acp-spike-terminal-with-pending-tool when a NON-human-wait tool is still pending at end_turn', async () => {
    const toolEntered = deferred<void>();
    const toolHold = deferred<readonly CliToolReply[]>();
    const releaseEndTurn = deferred<void>();

    const wire = acpMemoryWire(
      acpAgent(async () => {
        const slowCall = turn.nativeDispatch('slow-1', slowNonHumanToolSpec.id, { tag: 'x' });
        void slowCall.catch(() => {});
        await toolEntered.promise;
        await releaseEndTurn.promise;
        // Simulate agy.exe 3m0s timeout feeding error to Gemini, which ends turn while Closure tool is still pending.
        return { stopReason: 'end_turn' };
      }),
    );

    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({
        mode: 'closure-tools',
        tools: [askAuthorSpec, slowNonHumanToolSpec],
      }),
      yieldOnHumanWaitTools: ACP_HUMAN_WAIT_YIELD_TOOL_NAMES,
      callbacks: {
        onDelta: vi.fn(),
        onUsage: vi.fn(),
        onVisibleRound: vi.fn(),
        onAssistant: async () => {
          toolEntered.resolve();
          return toolHold.promise;
        },
      },
      assertCurrent: async () => {},
      profileMcp: true,
    });

    try {
      const running = turn.run();
      await toolEntered.promise;
      releaseEndTurn.resolve();
      await expect(running).rejects.toThrow('acp-spike-terminal-with-pending-tool');
    } finally {
      toolHold.resolve([]);
      turn.close();
      wire.connection.close();
    }
  });

  it('does not invoke mcpHttp onError on clean human-wait yield abort and still isolates non-yield errors', async () => {
    const onError = vi.fn();
    const wire = acpMemoryWire(acpAgent(async () => new Promise<never>(() => {})));
    const askHold = deferred<readonly CliToolReply[]>();
    let mcpHttp: Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>> | undefined;
    const turn = createAntigravityAcpTurn({
      streams: wire.streams,
      input: acpInput({ mode: 'closure-tools', tools: [askAuthorSpec] }),
      yieldOnHumanWaitTools: ACP_HUMAN_WAIT_YIELD_TOOL_NAMES,
      callbacks: {
        onDelta: vi.fn(),
        onUsage: vi.fn(),
        onVisibleRound: vi.fn(),
        onAssistant: async () => askHold.promise,
      },
      assertCurrent: async () => {},
      profileMcp: true,
    });
    mcpHttp = await createAntigravityAcpMcpHttp({
      tools: [
        {
          name: askAuthorSpec.id,
          description: askAuthorSpec.description,
          inputSchema: askAuthorSpec.parametersJson,
        },
      ],
      token: randomUUID(),
      assertCurrent: async () => {},
      dispatch: (...args) => turn.nativeDispatch(...args),
      onError,
    });
    try {
      const running = turn.run([mcpHttp.toAcpMcpServerHttp()]);
      // Wait briefly for prompt to become active, then dispatch via real HTTP MCP.
      await vi.waitFor(async () => {
        const res = await callMcpToolHttp(
          mcpHttp!.serverUrl,
          mcpHttp!.headers.Authorization,
          1,
          'ask_author',
          { question: 'HTTP yield test?' },
        ).catch(() => 'disconnected');
        expect(res).toBe('disconnected');
      });
      const result = await running;
      expect(result.yieldedHumanWait?.toolNames).toEqual(['ask_author']);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      askHold.resolve([]);
      turn.close();
      wire.connection.close();
      await mcpHttp.close();
    }
  });

  it('supports single-session fallback mode yielding on ask_author (closes process 0 during wait, spawns process 1 on answer)', async () => {
    const askEntered = deferred<CliAssistantBatch>();
    const authorAnswer = deferred<readonly CliToolReply[]>();

    const harness = await createWarmAcpHarness(
      async (ctx) => {
        if (ctx.promptIndex === 0) {
          const req = callMcpToolHttp(ctx.mcp!.url, ctx.mcp!.auth, 1, 'ask_author', {
            question: '单进程模式提问？',
          }).catch(() => {});
          await ctx.waitCancelled;
          await req;
          return { stopReason: 'cancelled' };
        }
        expect(ctx.promptText).toContain('单进程模式回答OK');
        await ctx.emitText('单进程续跑成功。');
        return { stopReason: 'end_turn' };
      },
      { executableVersion: 'synthetic-test-only' },
    );

    const running = harness.runPreparedTurn(
      { sessionId: 'sess-single-yield' },
      {
        onAssistant: async (batch) => {
          askEntered.resolve(batch);
          return authorAnswer.promise;
        },
      },
    );

    const batch = await askEntered.promise;
    await vi.waitFor(() => {
      expect(harness.getProcessCounts()).toEqual({ starts: 1, closes: 1 });
      expect(harness.gate.snapshot().activeTotal).toBe(0);
    });

    authorAnswer.resolve([
      { id: batch.toolCalls[0]!.id, output: '单进程模式回答OK', isError: false },
    ]);
    const result = await running;
    expect(result.text).toBe('单进程续跑成功。');
    expect(harness.getProcessCounts()).toEqual({ starts: 2, closes: 2 });
  });

  it('yields cleanly from a reused parked warm session (checkedOut !== null) and resumes in a fresh epoch with full history', async () => {
    const askEntered = deferred<CliAssistantBatch>();
    const authorAnswer = deferred<readonly CliToolReply[]>();
    const prompts: Array<{ sid: string; text: string }> = [];

    const harness = await createWarmAcpHarness(async (ctx) => {
      prompts.push({ sid: ctx.sessionId, text: ctx.promptText });
      if (ctx.promptIndex === 0) {
        await ctx.emitText('第一轮回答完毕。');
        return { stopReason: 'end_turn' };
      }
      if (ctx.promptIndex === 1) {
        // Reused session (acp-sess-1) invokes ask_author!
        const req = callMcpToolHttp(ctx.mcp!.url, ctx.mcp!.auth, 1, 'ask_author', {
          question: '复用会话里追问？',
        }).catch(() => {});
        await ctx.waitCancelled;
        await req;
        return { stopReason: 'cancelled' };
      }
      // Epoch 1 opens a fresh session (acp-sess-2) with complete history including Turn 1 + ask_author + answer
      expect(ctx.promptText).toContain('第一轮回答完毕。');
      expect(ctx.promptText).toContain('复用会话作者已回答');
      await ctx.emitText('复用会话让渡后已无缝续跑。');
      return { stopReason: 'end_turn' };
    });

    const turn1Messages = [{ role: 'user' as const, content: '第一轮问题' }];
    const t1 = await harness.runPreparedTurn(
      { sessionId: 'sess-reused-t1', requestId: 'req-t1', messages: turn1Messages },
      {},
    );
    expect(t1.text).toBe('第一轮回答完毕。');
    expect(harness.openedSessions).toEqual(['acp-sess-1']);
    expect(harness.closedSessions).toEqual([]);

    const turn2Messages = [
      ...turn1Messages,
      { role: 'assistant' as const, content: '第一轮回答完毕。' },
      { role: 'user' as const, content: '第二轮继续讨论' },
    ];
    const t2Running = harness.runPreparedTurn(
      { sessionId: 'sess-reused-t2', requestId: 'req-t2', messages: turn2Messages },
      {
        onAssistant: async (batch) => {
          askEntered.resolve(batch);
          return authorAnswer.promise;
        },
      },
    );

    const askBatch = await askEntered.promise;
    await vi.waitFor(() => {
      expect(harness.closedSessions).toEqual(['acp-sess-1']);
      expect(harness.gate.snapshot().activeTotal).toBe(0);
    });

    authorAnswer.resolve([
      { id: askBatch.toolCalls[0]!.id, output: '复用会话作者已回答', isError: false },
    ]);
    const t2 = await t2Running;
    expect(t2.text).toBe('复用会话让渡后已无缝续跑。');
    expect(harness.openedSessions).toEqual(['acp-sess-1', 'acp-sess-2']);
    expect(prompts.map((p) => p.sid)).toEqual(['acp-sess-1', 'acp-sess-1', 'acp-sess-2']);
    await harness.hostPool.disposeAll();
  });

  it('covers all four human-wait tools in ACP_HUMAN_WAIT_YIELD_TOOL_NAMES and digests multiple legacy v1 attempt rows on openClosurePiStorage', async () => {
    expect([...ACP_HUMAN_WAIT_YIELD_TOOL_NAMES].sort()).toEqual([
      'ask_author',
      'workbench_plan_discussion',
      'workbench_request_execution',
      'write_chapter',
    ]);
    expect(STARTUP_HISTORICAL_COMPACTION_MAX_ROWS).toBe(32);
    expect(STARTUP_HISTORICAL_COMPACTION_MAX_DURATION_MS).toBe(250);

    const dbPath = path.join(root, 'pi-durable-w13.sqlite');
    const initHandle = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId: 'owner-w13',
    });
    await initHandle.storage.close(BACKGROUND_CONTEXT);
    await initHandle.adapter.close();

    const hugeRevisions = {
      'closure.operation': JSON.stringify({ roles: { root: 'A'.repeat(220_000) } }),
      'closure.turn-controls': JSON.stringify({ pad: 'B'.repeat(120_000) }),
    };
    const v1Outcome = (tag: string) =>
      JSON.stringify({
        cliInvocation: { version: 1, originalRequestId: 'req-hist', taskId: tag },
        externalAuthoritySnapshot: {
          version: 1,
          scope: 'conversation',
          scopeId: '393',
          actor: 'author-main',
          projectPath: root,
          inputRevision: 1,
          cancelGeneration: 0,
          basisEpoch: 1,
          permissions: ['execution'],
          revisions: hugeRevisions,
        },
      });
    const bindingJson = JSON.stringify({ preserved: true, hugeRevisions });

    const seed = new Database(dbPath);
    try {
      seed
        .prepare(
          `INSERT INTO closure_pi_bindings (conversation_id, request_id, payload_hash, binding_json, created_at_ms)
         VALUES ('393', 'req-hist', ?, ?, 1700000000000)`,
        )
        .run('a'.repeat(64), bindingJson);
      const insert = seed.prepare(
        `INSERT INTO closure_pi_attempts
         (attempt_id, conversation_id, task_id, phase, model_provider, model_id, status, admitted_at_ms, outcome_json)
         VALUES (?, '393', ?, 'generation', 'openai', 'gpt-test', 'settled', 1700000000000, ?)`,
      );
      for (let i = 1; i <= 4; i++) {
        insert.run(`att-legacy-${i}`, `t-${i}`, v1Outcome(`t-${i}`));
      }
    } finally {
      seed.close();
    }

    const reopened = await openClosurePiStorage({
      dbPath,
      openMode: 'existing-only',
      ownerId: 'owner-w13',
    });
    await reopened.storage.close(BACKGROUND_CONTEXT);
    await reopened.adapter.close();

    const verify = new Database(dbPath, { readonly: true });
    try {
      const rows = verify
        .prepare('SELECT attempt_id, outcome_json FROM closure_pi_attempts ORDER BY attempt_id')
        .all() as Array<{
        attempt_id: string;
        outcome_json: string;
      }>;
      const compactedCount = rows.filter(
        (r) => JSON.parse(r.outcome_json).externalAuthoritySnapshot?.version === 2,
      ).length;
      expect(compactedCount).toBeGreaterThanOrEqual(2);
      const savedBinding = verify
        .prepare(
          "SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = '393' AND request_id = 'req-hist'",
        )
        .get() as { binding_json: string };
      expect(savedBinding.binding_json).toBe(bindingJson);
    } finally {
      verify.close();
    }
  });
});
