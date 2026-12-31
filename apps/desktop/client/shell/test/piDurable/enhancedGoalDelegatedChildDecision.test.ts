import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  PiNativeOperationRef,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { enhancedGenerationConfigSchema } from '@closure/shared-contracts';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';

const state = vi.hoisted(() => ({
  config: { keys: [] } as Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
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
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...(ref.keyId === 'default' ? { keyId: 'writer', modelId: 'draft' } : ref),
      protocol: 'openai-compatible',
    }),
    handleGenerateText: () => {
      throw new Error('unconfigured real provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unconfigured real provider');
    },
  })),
);

import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  captureNativeOperation,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { rmBestEffort } from './piDurableFixture';

const rootDir = mkdtempSync(join(tmpdir(), 'delegated-child-decision-'));
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  state.config = { keys: [] };
});

afterAll(() => rmBestEffort(rootDir));

describe('real SQLite delegated child decisionOriginal through R18/TVD decision admission', () => {
  it('completes an effective enhanced goal with a delegated writer child (no OPERATION_REVISION) and routes evaluator decisions through the owning root operation', async () => {
    let judgeCalls = 0;
    const server = createServer(async (req, res) => {
      judgeCalls++;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        questions: Record<string, { criteria: Record<string, string> }>;
      };
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([id, q]) => {
          const choices = Object.keys(q.criteria);
          return [
            id,
            {
              type: 'choice',
              choice: choices[0]!,
              probabilities: Object.fromEntries(choices.map((c, i) => [c, i === 0 ? 1 : 0])),
            },
          ];
        }),
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answers, usage: { input_tokens: 15, output_tokens: 0 } }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((done, reject) => server.close((e) => (e ? reject(e) : done())));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('server-address-unavailable');

    const endpoint = `http://127.0.0.1:${addr.port}/v1/systemone`;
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
          decision: { backend: 'llama-systemone', endpoint },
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

    const projectDir = join(rootDir, 'proj-1');
    mkdirSync(projectDir, { recursive: true });
    const gateway = createGatewayModels({
      gatewayDispatch: async (call): Promise<TextGenerationResponse> => ({
        model: call.payload.ref.modelId,
        text: '渡口起火真实正文。',
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 7, totalTokens: 12 },
      }),
    });
    gateway.setModelHardLimits('writer', 'draft', {
      version: 1,
      provenance: 'synthetic-provider-hard-cap',
      contextWindow: 4096,
      maxOutputTokens: 256,
    });

    const host = await openClosureDialogueHost({
      projectPath: projectDir,
      actor: 'enhanced-delegated-test',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 20_000 }) },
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
        projectPath: projectDir,
        runPlan: { planId: 'plan-real-delegated' },
        roles: {
          director: { slot: 'configured-default', maxOutputTokens: 256 },
          'writer-draft': {
            slot: 'configured-default',
            maxOutputTokens: 256,
            permissionMode: 'execution' as const,
            maxRounds: 2,
          },
        },
      },
      () => ({ ceilingTokens: 20_000 }),
    );
    const rootRun = await host.ports.runNativeOperationRoot!({
      projectPath: projectDir,
      source: 'chapter-chain',
      invocationKey: 'chapter:real-delegated',
      attempt: 1,
      role: 'director',
      userContent: '写第十章《渡口起火》',
      capture,
      rootCallKey: 'chapter:real-delegated#1',
    });

    const childSessionId = 'chain:real-delegated:draft-writer-agent:revision:3:turn:1';
    const childRequestId = `child:${childSessionId}`;
    const childRun = await host.ports.runNativeChild(
      {
        projectPath: projectDir,
        parentSessionId: rootRun.operation.sessionId,
        childSessionId,
        role: 'writer-draft',
        requestId: childRequestId,
        systemPrompt: '你是写手。',
        taskPrompt: '起草第十章《渡口起火》。',
        operation: {
          ref: rootRun.operation,
          role: 'writer-draft',
          source: 'chapter-chain',
          invocationKey: 'draft-writer-agent:revision:3:turn:1',
          attempt: 1,
        },
        tools: [],
        permissionMode: 'execution',
        maxRounds: 1,
        abort: new AbortController().signal,
      },
      async () => {
        throw new Error('no tools');
      },
    );
    expect(childRun.status).toBe('completed');

    // Confirm real SQLite row of delegated writer child lacks OPERATION_REVISION and carries OPERATION_ORIGIN_REVISION.
    const db = new Database(
      join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      {
        readonly: true,
      },
    );
    try {
      const row = db
        .prepare(
          `SELECT b.binding_json FROM closure_pi_bindings b
           JOIN closure_pi_session_map m ON m.conversation_id = b.conversation_id
           WHERE m.project_path=? AND m.business_id=? AND b.request_id=?`,
        )
        .get(projectDir, childSessionId, childRequestId) as { binding_json: string };
      const parsed = JSON.parse(row.binding_json) as {
        authority: { revisions: Record<string, unknown> };
      };
      expect(parsed.authority.revisions[OPERATION_REVISION]).toBeUndefined();
      expect(parsed.authority.revisions[OPERATION_ORIGIN_REVISION]).toBeTruthy();
    } finally {
      db.close();
    }

    const writerChildOp: PiNativeOperationRef = {
      projectPath: projectDir,
      sessionId: childSessionId,
      originalRequestId: childRequestId,
    };
    let publishedCount = 0;
    const goalResult = await host.ports.runNativeEnhancedGoal!(
      {
        ref: { operation: rootRun.operation, goalKey: 'chapter:real-delegated-goal' },
        family: 'write',
        role: 'writer-draft',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
        ],
        materials: [],
        abort: new AbortController().signal,
        validateSource: async () => undefined,
      },
      {
        executeTool: async () => {
          throw new Error('no tools');
        },
        normal: async () => ({
          kind: 'candidate',
          data: { title: '渡口起火', content: '渡口起火真实正文。' },
          operation: writerChildOp,
        }),
        publish: async ({ candidateSha256 }) => {
          publishedCount++;
          return { kind: 'published', candidateSha256 };
        },
        validatePublished: async () => true,
      },
    );
    expect(goalResult.view.completed, JSON.stringify(goalResult.view)).toBe(true);
    expect(publishedCount).toBe(1);
    // Both pre-publication readiness and post-publication final goal validation executed cleanly.
    expect(judgeCalls).toBe(2);
  });
});
