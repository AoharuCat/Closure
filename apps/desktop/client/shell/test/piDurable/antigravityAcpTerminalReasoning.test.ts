import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { methods } from '@agentclientprotocol/sdk';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import { fitAgyHistoryToBudget } from '../../../../../../packages/model-protocols/src/antigravityCli/nativeProtocol';
import {
  WORKSPACE_DIRECTORY_NAME,
  type CliProviderAdapter,
  type PiNativeToolSpec,
  type PiNativeTurnEvent,
  type ResolvedModel,
} from '@closure/shared-contracts';

const externalBoundaries = vi.hoisted(() => ({
  vectorOpen: vi.fn(() => {
    throw new Error('unexpected vector operation');
  }),
}));
vi.mock('@closure/storage-engine/db/sqliteVecVectorStore', () => ({
  SqliteVecVectorStore: { open: externalBoundaries.vectorOpen },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('ACP terminal reasoning fixture forbids HTTP dispatch');
    },
    handleGenerateTextStream: () => {
      throw new Error('ACP terminal reasoning fixture forbids HTTP dispatch');
    },
    resolveModel: () => {
      throw new Error('ACP terminal reasoning fixture injects model resolution');
    },
  })),
);
vi.mock('../../main/ipc/toolExecution', () => ({
  handleToolExecute: () => {
    throw new Error('ACP terminal reasoning fixture forbids legacy executor');
  },
}));

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createAntigravityAcpTurn } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurn';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  mapTranscriptToWire,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { acpAgent, acpMemoryWire } from '../antigravityAcpFixture';
import { rmBestEffort } from './piDurableFixture';

type StoredEntry = { id: number; model?: Message[] };
type AttemptRow = { attempt_id: string; outcome_json: string };

const TOOL_SPEC: PiNativeToolSpec = {
  id: 'synthetic_lookup',
  description: 'Synthetic lookup tool for ACP terminal reasoning tests',
  parametersJson: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  },
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  try {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  } finally {
    expect(externalBoundaries.vectorOpen).not.toHaveBeenCalled();
  }
});

interface ScenarioStep {
  readonly thoughtChunks?: readonly string[];
  readonly textChunks?: readonly string[];
  readonly toolCall?: {
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  };
}

async function runAcpHostScenario(options: {
  readonly steps: readonly ScenarioStep[];
  readonly withTools?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), 'closure-acp-reasoning-'));
  _setModelConfigDirForTest(join(root, 'isolated-model-config'));

  const events: PiNativeTurnEvent[] = [];
  const resources: Array<() => void> = [];
  const hostRef: { current?: ClosureDialogueHost } = {};
  const unregisterRef: { current?: () => void } = {};

  cleanups.push(async () => {
    for (const close of resources.reverse()) close();
    await hostRef.current?.close();
    unregisterRef.current?.();
    _setModelConfigDirForTest(null);
    const canonical = realpathSync(root);
    expect(basename(canonical)).toMatch(/^closure-acp-reasoning-/);
    expect(dirname(canonical).toLowerCase()).toBe(realpathSync(tmpdir()).toLowerCase());
    rmBestEffort(canonical);
    expect(existsSync(canonical)).toBe(false);
  });

  const adapter: CliProviderAdapter = {
    protocol: 'antigravity-cli',
    capabilities: {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: false,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'live',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
    },
    discover: async () => ({
      protocol: 'antigravity-cli',
      status: 'ready',
      checkedAt: Date.now(),
      models: [],
    }),
    runTurn: async (input, callbacks) => {
      const turnRef: { current?: ReturnType<typeof createAntigravityAcpTurn> } = {};
      let receivedReasoningLen = 0;
      let receivedTextLen = 0;
      let streamWaiter: (() => void) | undefined;
      const observedCallbacks: typeof callbacks = {
        ...callbacks,
        onDelta(field, chunk) {
          if (field === 'reasoning') receivedReasoningLen += chunk.length;
          else receivedTextLen += chunk.length;
          callbacks.onDelta(field, chunk);
          streamWaiter?.();
        },
      };
      const waitForStreamDelivery = async (
        expectedReasoningLen: number,
        expectedTextLen: number,
      ) => {
        if (receivedReasoningLen >= expectedReasoningLen && receivedTextLen >= expectedTextLen)
          return;
        await new Promise<void>((resolve) => {
          streamWaiter = () => {
            if (
              receivedReasoningLen >= expectedReasoningLen &&
              receivedTextLen >= expectedTextLen
            ) {
              streamWaiter = undefined;
              resolve();
            }
          };
        });
      };
      const app = acpAgent(async ({ params, client }) => {
        for (const step of options.steps) {
          const targetReasoningLen =
            receivedReasoningLen + (step.thoughtChunks ?? []).join('').length;
          const targetTextLen = receivedTextLen + (step.textChunks ?? []).join('').length;
          for (const chunk of step.thoughtChunks ?? []) {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: chunk },
              },
            });
          }
          for (const chunk of step.textChunks ?? []) {
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: chunk },
              },
            });
          }
          if (step.toolCall) {
            // In-process nativeDispatch bypasses HTTP, so wait for the NDJSON notifications
            // sent ahead of this tool call to finish draining through acpMemoryWire.
            await waitForStreamDelivery(targetReasoningLen, targetTextLen);
            const reply = await turnRef.current!.nativeDispatch(
              step.toolCall.id,
              step.toolCall.name,
              step.toolCall.args,
            );
            expect(reply).toMatchObject({ ok: true });
          }
        }
        return { stopReason: 'end_turn' };
      });
      const wire = acpMemoryWire(app);
      const turn = createAntigravityAcpTurn({
        streams: wire.streams,
        input,
        callbacks: observedCallbacks,
        profileMcp: true,
        assertCurrent: async () => {
          input.signal.throwIfAborted();
        },
      });
      turnRef.current = turn;
      resources.push(() => {
        turn.close();
        wire.connection.close();
      });
      return await turn.run();
    },
    cancel: async () => {},
  };

  unregisterRef.current = registerCliProviderAdapter(adapter);
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      throw new Error('ACP fixture must stay on native external transport');
    },
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    qualifyExternalTurn: () => undefined,
    resolveExternalTurnMode: (_ref, hasTools) => (hasTools ? 'closure-tools' : 'text-only'),
    runBudgetPlans: {
      resolve: (id) => (id === 'synthetic-reasoning-plan' ? { ceilingTokens: 2000 } : undefined),
    },
    resolveExternalModel: (ref) =>
      ({
        protocol: 'antigravity-cli',
        cliExecutable: 'synthetic-acp-peer',
        ...ref,
      }) as ResolvedModel,
  });
  hostRef.current = host;

  const outcome = await host.ports.runNativeTurn(
    {
      projectPath: root,
      sessionId: 'synthetic-acp-reasoning-session',
      requestId: 'turn:acp-reasoning:1',
      userContent: 'Analyze and answer.',
      externalMode: options.withTools ? 'closure-tools' : 'text-only',
      modelRef: { keyId: 'synthetic-acp-key', modelId: 'synthetic-acp-model' },
      permissionMode: 'suggest',
      maxRounds: 4,
      runPlan: { planId: 'synthetic-reasoning-plan' },
      tools: options.withTools ? [TOOL_SPEC] : [],
      abort: new AbortController().signal,
      onEvent: (event) => events.push(event),
    },
    async () => ({ output: 'LOOKUP_RESULT_OK' }),
  );

  const db = new Database(join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  let entries: StoredEntry[];
  let attempts: AttemptRow[];
  try {
    entries = (
      db.prepare('SELECT record FROM entries ORDER BY id').all() as { record: string }[]
    ).map((row) => JSON.parse(row.record) as StoredEntry);
    attempts = db
      .prepare('SELECT attempt_id, outcome_json FROM closure_pi_attempts ORDER BY rowid')
      .all() as AttemptRow[];
  } finally {
    db.close();
  }

  const allMessages = entries.flatMap((entry) => entry.model ?? []);
  const assistants = allMessages.filter(
    (message): message is AssistantMessage => message.role === 'assistant',
  );
  const assistantEvents = events.filter(
    (event): event is Extract<PiNativeTurnEvent, { kind: 'assistant' }> =>
      event.kind === 'assistant',
  );

  return { outcome, allMessages, assistants, assistantEvents, attempts };
}

describe('ACP terminal reasoning passthrough (AntigravityAcpTurn -> NativeExternalTurn -> PiDurable)', () => {
  it('preserves streamed thinking blocks on final assistant message for pure dialogue turns and honors Tier 3 stripping', async () => {
    const result = await runAcpHostScenario({
      steps: [
        {
          thoughtChunks: ['先分析人物动机，', '再组织最终回答。'],
          textChunks: ['最终回答内容。'],
        },
      ],
    });

    expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({ status: 'completed' });
    expect(result.assistants).toHaveLength(1);
    const finalAssistant = result.assistants[0]!;
    const thinkingBlocks = finalAssistant.content.filter((part) => part.type === 'thinking');
    const textBlocks = finalAssistant.content.filter((part) => part.type === 'text');
    expect(thinkingBlocks).toEqual([
      { type: 'thinking', thinking: '先分析人物动机，再组织最终回答。' },
    ]);
    expect(textBlocks).toEqual([{ type: 'text', text: '最终回答内容。' }]);

    expect(result.assistantEvents).toHaveLength(1);
    expect(result.assistantEvents[0]).toMatchObject({
      text: '最终回答内容。',
      reasoning: '先分析人物动机，再组织最终回答。',
    });

    const attemptOutcome = JSON.parse(result.attempts[0]!.outcome_json) as {
      cliProviderCompletion?: { textSha256?: string; reasoningSha256?: string };
    };
    expect(attemptOutcome.cliProviderCompletion?.textSha256).toBe(
      createHash('sha256').update('最终回答内容。', 'utf8').digest('hex'),
    );
    expect(attemptOutcome.cliProviderCompletion?.reasoningSha256).toBe(
      createHash('sha256').update('先分析人物动机，再组织最终回答。', 'utf8').digest('hex'),
    );

    // Verify Wave 13 Tier 3 contract: projected wire history carries `reasoning_content`
    // and `fitAgyHistoryToBudget` strips historical `reasoning_content` cleanly when over budget.
    const wire = mapTranscriptToWire(result.allMessages, {
      preserveToolFacts: true,
    }).wireMessages.filter((message) => message.role !== 'system');
    const projectedAssistant = wire.find((message) => message.role === 'assistant');
    expect(projectedAssistant).toMatchObject({
      role: 'assistant',
      content: '最终回答内容。',
      reasoning_content: '先分析人物动机，再组织最终回答。',
    });
    const fullBytes = Buffer.byteLength(JSON.stringify(wire), 'utf8');
    const fitted = fitAgyHistoryToBudget(wire, fullBytes - 10, 0);
    expect(fitted.foldedCount).toBeGreaterThanOrEqual(1);
    const fittedAssistant = fitted.history.find(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        (item as { role?: unknown }).role === 'assistant',
    ) as Record<string, unknown> | undefined;
    expect(fittedAssistant?.content).toBe('最终回答内容。');
    expect('reasoning_content' in (fittedAssistant ?? {})).toBe(false);
  });

  it('preserves final-batch reasoning after tool calls without duplicating earlier tool-round reasoning', async () => {
    const result = await runAcpHostScenario({
      withTools: true,
      steps: [
        {
          thoughtChunks: ['第一轮思考：需要查询设定。'],
          textChunks: ['我先查询一下。'],
          toolCall: { id: 'call-1', name: TOOL_SPEC.id, args: { query: 'hero' } },
        },
        {
          thoughtChunks: ['第二轮思考：', '整合查询结果。'],
          textChunks: ['整合后的最终回复。'],
        },
      ],
    });

    expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({ status: 'completed' });
    expect(result.assistants).toHaveLength(2);

    const [toolRoundAssistant, finalAssistant] = result.assistants;
    expect(toolRoundAssistant!.content.filter((part) => part.type === 'thinking')).toEqual([
      { type: 'thinking', thinking: '第一轮思考：需要查询设定。' },
    ]);
    expect(finalAssistant!.content.filter((part) => part.type === 'thinking')).toEqual([
      { type: 'thinking', thinking: '第二轮思考：整合查询结果。' },
    ]);
    expect(finalAssistant!.content.filter((part) => part.type === 'text')).toEqual([
      { type: 'text', text: '整合后的最终回复。' },
    ]);

    expect(result.assistantEvents).toHaveLength(2);
    expect(result.assistantEvents[0]).toMatchObject({
      text: '我先查询一下。',
      reasoning: '第一轮思考：需要查询设定。',
    });
    expect(result.assistantEvents[1]).toMatchObject({
      text: '整合后的最终回复。',
      reasoning: '第二轮思考：整合查询结果。',
    });
  });

  it('does not leak tool-round reasoning into a final answer batch that has no reasoning', async () => {
    const result = await runAcpHostScenario({
      withTools: true,
      steps: [
        {
          thoughtChunks: ['仅在工具调用前思考。'],
          toolCall: { id: 'call-1', name: TOOL_SPEC.id, args: { query: 'lore' } },
        },
        {
          textChunks: ['直接给出最终答案。'],
        },
      ],
    });

    expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({ status: 'completed' });
    expect(result.assistants).toHaveLength(2);

    const [toolRoundAssistant, finalAssistant] = result.assistants;
    expect(toolRoundAssistant!.content.filter((part) => part.type === 'thinking')).toEqual([
      { type: 'thinking', thinking: '仅在工具调用前思考。' },
    ]);
    expect(finalAssistant!.content.filter((part) => part.type === 'thinking')).toEqual([]);
    expect(finalAssistant!.content.filter((part) => part.type === 'text')).toEqual([
      { type: 'text', text: '直接给出最终答案。' },
    ]);

    expect(result.assistantEvents).toHaveLength(2);
    expect(result.assistantEvents[1]?.reasoning).toBeUndefined();
    const attemptOutcome = JSON.parse(result.attempts[0]!.outcome_json) as {
      cliProviderCompletion?: { reasoningSha256?: string };
    };
    expect(attemptOutcome.cliProviderCompletion?.reasoningSha256).toBeUndefined();
  });

  it('remains 100% backward compatible when a turn produces no reasoning', async () => {
    const result = await runAcpHostScenario({
      steps: [
        {
          textChunks: ['纯文本回答，无思考流。'],
        },
      ],
    });

    expect(result.outcome, JSON.stringify(result.outcome)).toMatchObject({ status: 'completed' });
    expect(result.assistants).toHaveLength(1);
    expect(result.assistants[0]!.content).toEqual([
      { type: 'text', text: '纯文本回答，无思考流。' },
    ]);
    expect(result.assistantEvents).toHaveLength(1);
    expect(result.assistantEvents[0]?.text).toBe('纯文本回答，无思考流。');
    expect(result.assistantEvents[0]?.reasoning).toBeUndefined();

    const attemptOutcome = JSON.parse(result.attempts[0]!.outcome_json) as {
      cliProviderCompletion?: { textSha256?: string; reasoningSha256?: string };
    };
    expect(attemptOutcome.cliProviderCompletion?.textSha256).toBe(
      createHash('sha256').update('纯文本回答，无思考流。', 'utf8').digest('hex'),
    );
    expect(attemptOutcome.cliProviderCompletion?.reasoningSha256).toBeUndefined();
  });
});
