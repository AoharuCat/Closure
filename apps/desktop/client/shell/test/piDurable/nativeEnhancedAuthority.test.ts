import { createServer, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DecisionRequest,
  ModelConfig,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { enhancedGenerationConfigSchema } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';

const state = vi.hoisted(() => ({
  config: { keys: [] } as Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
  judgeResolutions: 0,
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => state.config,
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('no credentials in fixture');
  },
  decrypt: () => {
    throw new Error('no credentials in fixture');
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => {
      if (ref.keyId === 'judge') {
        state.judgeResolutions++;
        throw new Error('decision must never enter chat resolution');
      }
      return {
        ...(ref.keyId === 'default' ? { keyId: 'writer', modelId: 'draft' } : ref),
        protocol: 'openai-compatible',
      };
    },
    handleGenerateText: () => {
      throw new Error('unconfigured real provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unconfigured real provider');
    },
  })),
);
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { rmBestEffort } from './piDurableFixture';

const root = mkdtempSync(join(tmpdir(), 'native-enhanced-authority-'));
const cleanups: (() => Promise<unknown>)[] = [];
let ordinal = 0;
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  state.judgeResolutions = 0;
  state.config = { keys: [] };
});
afterAll(() => rmBestEffort(root));
const reply = (res: ServerResponse, body: unknown) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const liveTool = {
  id: 'owned_live_judge_probe',
  description: 'Observe a committed live original.',
  parametersJson: { type: 'object', properties: {}, additionalProperties: false },
};
async function fixture(
  ceiling = 10_000,
  usage: 'complete' | 'partial' | 'missing' = 'complete',
  live = false,
) {
  let externalCalls = 0;
  const server = createServer(async (req, res) => {
    externalCalls++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const answers = Object.fromEntries(
      Object.entries(body.questions as Record<string, { criteria: Record<string, string> }>).map(
        ([id, q]) => {
          const choices = Object.keys(q.criteria);
          const selected = choices[0]!;
          return [
            id,
            {
              type: 'choice',
              choice: selected,
              probabilities: Object.fromEntries(
                choices.map((choice, i) => [choice, i === 0 ? 1 : 0]),
              ),
            },
          ];
        },
      ),
    );
    reply(res, {
      answers,
      ...(usage === 'missing'
        ? {}
        : {
            usage:
              usage === 'partial' ? { input_tokens: 10 } : { input_tokens: 23, output_tokens: 0 },
          }),
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((done, reject) => server.close((e) => (e ? reject(e) : done())));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture-server');
  state.config = {
    keys: [
      {
        id: 'writer',
        name: 'Synthetic writer',
        protocol: 'openai-compatible',
        baseUrl: 'https://writer.invalid/v1',
        apiKey: 'synthetic-only',
        models: [{ id: 'draft', alias: 'Draft', capability: 'text', enabled: true }],
      },
      {
        id: 'judge',
        name: 'Synthetic decision',
        protocol: 'openai-compatible',
        apiKey: 'synthetic-only',
        decision: {
          backend: 'llama-systemone',
          endpoint: `http://127.0.0.1:${address.port}/v1/systemone`,
        },
        models: [
          { id: 'fixture-decision', alias: 'Decision', capability: 'decision', enabled: true },
        ],
      },
    ],
    enhancedGeneration: enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      manualEnabled: true,
      evaluator: { keyId: 'judge', modelId: 'fixture-decision' },
    }),
  };
  const project = join(root, String(++ordinal));
  mkdirSync(project, { recursive: true });
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      const messages = call.payload.request.messages;
      const probe =
        live &&
        JSON.stringify(messages).includes('Live judge child task') &&
        !messages.some((message) => message.role === 'tool');
      return {
        model: call.payload.ref.modelId,
        text: probe ? 'Actual committed tool preface.' : 'actual native candidate',
        finishReason: probe ? 'tool_use' : 'stop',
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
        ...(probe
          ? { toolCalls: [{ id: 'owned-live-probe', name: liveTool.id, arguments: '{}' }] }
          : {}),
      };
    },
  });
  gateway.setModelHardLimits('writer', 'draft', {
    version: 1,
    provenance: 'synthetic-provider-hard-cap',
    contextWindow: 256,
    maxOutputTokens: 64,
  });
  const host: ClosureDialogueHost = await openClosureDialogueHost({
    projectPath: project,
    actor: 'enhanced-test',
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: ceiling }) },
    localDecisionRuntime: {
      assertSelection: () => {},
      runDecision: (_binding, signal, physical) => physical(signal, {}),
    },
    enhancedDecisionQualification: ({ request }) => ({
      provenance: 'synthetic-loopback-choice-fixture',
      rubricVersion: request.rubricVersion,
      adapterVersion: request.adapterVersion,
      prepareOptions: {
        llama: {
          modelId: 'fixture-decision',
          serverRevision: LLAMA_DECISION_SOURCE_REVISION,
          questionTypes: ['choice'],
          maxChoices: 8,
        },
      },
      usageUpperBound: {
        scope: 'request',
        usage: { measurement: 'estimated', inputTokens: 1000, outputTokens: 0 },
      },
    }),
  });
  cleanups.push(() => host.close());
  const capture = captureNativeOperation(
    {
      projectPath: project,
      runPlan: { planId: 'original-plan' },
      roles: {
        draft: {
          slot: 'configured-default',
          maxOutputTokens: 64,
          ...(live
            ? { toolCandidates: [liveTool], permissionMode: 'auto' as const, maxRounds: 2 }
            : {}),
        },
      },
    },
    () => ({ ceilingTokens: ceiling }),
  );
  const generated = await host.ports.runNativeOperationRoot!({
    projectPath: project,
    capture,
    role: 'draft',
    source: 'enhanced-native-fixture',
    invocationKey: 'original',
    rootCallKey: 'normal#1',
    attempt: 1,
    userContent: 'Original user goal',
  });
  const request: DecisionRequest = {
    requestId: 'original-goal-final-1',
    model: { keyId: 'judge', modelId: 'fixture-decision' },
    backend: 'llama-systemone',
    purpose: 'goal-validation',
    rubricVersion: 'fixture-goal-v1',
    adapterVersion: 'fixture-wire-v1',
    input: [{ type: 'text', text: generated.content }],
    questions: [
      {
        id: 'goal',
        type: 'choice',
        instructions: 'Check original goal.',
        choices: ['completed', 'not-completed'],
      },
    ],
  };
  const run = (
    extra: Partial<Parameters<NonNullable<typeof host.ports.runNativeEnhancedDecision>>[0]> = {},
  ) =>
    host.ports.runNativeEnhancedDecision!({
      operation: generated.operation,
      request,
      abort: new AbortController().signal,
      ...extra,
    });
  const read = <T>(fn: (db: Database.Database) => T) => {
    const db = new Database(join(project, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  return {
    host,
    project,
    generated,
    request,
    run,
    read,
    get externalCalls() {
      return externalCalls;
    },
  };
}

describe('enhanced decisions on the genuine native original and SQLite ledger', () => {
  it('uses an independent frozen judge on the actual native generation task and original budget', async () => {
    const f = await fixture();
    const result = await f.run();
    expect(result.answers[0]).toMatchObject({ type: 'choice', value: 'completed' });
    expect(f.externalCalls).toBe(1);
    expect(state.judgeResolutions).toBe(0);
    f.read((db) => {
      const rows = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
        conversation_id: string;
        task_id: string;
        phase: string;
        model_provider: string;
        model_id: string;
        outcome_json: string;
      }[];
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        conversation_id: rows[0]!.conversation_id,
        task_id: rows[0]!.task_id,
        phase: 'enhanced-decision:goal-validation',
        model_provider: 'judge',
        model_id: 'fixture-decision',
      });
      const original = JSON.parse(rows[0]!.outcome_json).runBudget;
      const decision = JSON.parse(rows[1]!.outcome_json);
      expect(decision.runBudget.budgetRef).toBe(original.budgetRef);
      expect(decision.runBudget.multiUnit).toBeUndefined();
      expect(decision.runBudget.settledTokens).toBe(23);
      expect(decision.nativeDecision).toMatchObject({
        budgetMode: 'observational',
        reportedUnits: { tokens: 23 },
        usageComplete: true,
      });
      expect(decision.nativeDecision.operation).toEqual(f.generated.operation);
      expect(decision.nativeDecision.selectionIdentity).toMatch(/^[a-f0-9]{64}$/);
      expect(rows[1]!.outcome_json).not.toContain('synthetic-only');
    });
  });
  it('binds a real live-tool judge to its exact assistant before the input completes', async () => {
    const f = await fixture(10_000, 'complete', true);
    const operation = {
      projectPath: f.project,
      sessionId: 'owned-live-judge-child',
      originalRequestId: 'owned-live-judge-input',
    };
    let callbacks = 0;
    const outcome = await f.host.ports.runNativeChild(
      {
        projectPath: f.project,
        parentSessionId: f.generated.operation.sessionId,
        childSessionId: operation.sessionId,
        requestId: operation.originalRequestId,
        role: 'draft',
        tools: [liveTool],
        permissionMode: 'auto',
        systemPrompt: 'Use the selected probe once, then answer.',
        taskPrompt: 'Live judge child task',
        maxRounds: 2,
        abort: new AbortController().signal,
        operation: {
          ref: f.generated.operation,
          role: 'draft',
          source: 'operation',
          invocationKey: 'owned-live-judge-child',
          attempt: 1,
          localRoot: true,
        },
      },
      async (call) => {
        callbacks++;
        expect(call.toolName).toBe(liveTool.id);
        const assistantEntryId = Number(call.sourceMessageId.slice(3));
        const before = f.read((db) =>
          JSON.parse(
            (
              db
                .prepare('SELECT record FROM submissions WHERE request_id=?')
                .get(operation.originalRequestId) as { record: string }
            ).record,
          ),
        );
        expect(before.status).not.toBe('done');
        expect(before.answer).toBeUndefined();
        await f.run({
          operation,
          request: { ...f.request, requestId: 'owned-live-goal-judgment' },
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          },
        });
        f.read((db) => {
          const current = JSON.parse(
            (
              db.prepare('SELECT record FROM submissions WHERE id=?').get(before.id) as {
                record: string;
              }
            ).record,
          );
          expect(current.status).not.toBe('done');
          const rows = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all() as {
            phase: string;
            status: string;
            conversation_id: string;
            task_id: string;
            outcome_json: string;
            usage_json: string;
          }[];
          expect(rows).toHaveLength(3);
          expect(rows.every((row) => row.status === 'settled')).toBe(true);
          const judge = rows.find((row) => row.phase === 'enhanced-decision:goal-validation')!;
          const assistant = JSON.parse(
            (
              db.prepare('SELECT record FROM entries WHERE id=?').get(assistantEntryId) as {
                record: string;
              }
            ).record,
          );
          const proof = JSON.parse(judge.outcome_json);
          expect(proof.nativeDecision.producer).toEqual({
            assistantEntryId,
            assistantEntrySha256: canonicalJsonHash(assistant),
          });
          expect(String(assistant.byTaskId)).toBe(judge.task_id);
          expect(String(assistant.conversationId)).toBe(judge.conversation_id);
          expect(proof.nativeDecision.operation).toEqual(operation);
          expect(proof.runBudget.budgetRef).toBe(
            JSON.parse(rows[0]!.outcome_json).runBudget.budgetRef,
          );
          expect(proof.runBudget.settledTokens).toBe(23);
          expect(JSON.parse(judge.usage_json).totalTokens).toBe(23);
        });
        return { output: 'Actual live proof accepted.', isError: false };
      },
    );
    expect(outcome).toMatchObject({ status: 'completed' });
    expect(callbacks).toBe(1);
    expect(f.externalCalls).toBe(1);
    f.read((db) => {
      expect(
        JSON.parse(
          (
            db
              .prepare('SELECT record FROM submissions WHERE request_id=?')
              .get(operation.originalRequestId) as { record: string }
          ).record,
        ).status,
      ).toBe('done');
      expect(
        (db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get() as { n: number }).n,
      ).toBe(4);
    });
  });
  it('refuses a different judge, changed registration and cancellation before external I/O', async () => {
    const f = await fixture();
    await expect(
      f.run({ request: { ...f.request, model: { keyId: 'judge', modelId: 'unfrozen' } } }),
    ).rejects.toThrow('role-mismatch');
    state.config.keys[1]!.models[0]!.enabled = false;
    await expect(f.run()).rejects.toThrow('registration-changed');
    state.config.keys[1]!.models[0]!.enabled = true;
    await f.host.ports.cancelNativeOperation!({ operation: f.generated.operation });
    await expect(f.run()).rejects.toThrow();
    expect(f.externalCalls).toBe(0);
  });
  it('does not promote the legacy observational ceiling into a hard cap', async () => {
    const f = await fixture(500);
    await expect(f.run()).resolves.toBeDefined();
    expect(f.externalCalls).toBe(1);
    f.read((db) => {
      const row = db
        .prepare('SELECT status,outcome_json FROM closure_pi_attempts WHERE phase=?')
        .get('enhanced-decision:goal-validation') as { status: string; outcome_json: string };
      expect(row.status).toBe('settled');
      const facts = JSON.parse(row.outcome_json);
      expect(facts.runBudget.multiUnit).toBeUndefined();
      expect(facts.runBudget.reservedTokens).toBeGreaterThan(500);
    });
  });
  it.each(['partial', 'missing'] as const)(
    'keeps %s usage unknown on the original observational attempt',
    async (usage) => {
      const f = await fixture(500, usage);
      await f.run();
      expect(f.externalCalls).toBe(1);
      f.read((db) => {
        const row = db
          .prepare('SELECT outcome_json,usage_json FROM closure_pi_attempts WHERE phase=?')
          .get('enhanced-decision:goal-validation') as {
          outcome_json: string;
          usage_json: string | null;
        };
        const facts = JSON.parse(row.outcome_json);
        expect(facts.runBudget.settledTokens).toBeUndefined();
        expect(facts.runBudget.multiUnit).toBeUndefined();
        expect(facts.nativeDecision.reportedUnits).toEqual({});
        expect(facts.nativeDecision.usageComplete).toBe(false);
        if (usage === 'partial') expect(JSON.parse(row.usage_json!)).toMatchObject({ input: 10 });
        else expect(row.usage_json).toBeNull();
      });
    },
  );
});
