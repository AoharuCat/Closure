import { finiteHttpModelResolver } from './finiteModelResolver';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { NativeDialoguePorts, TextGenerationResponse } from '@closure/shared-contracts';

const scope = vi.hoisted(() => ({
  current: {
    projectPath: '',
    parentSessionId: 'read-parent',
    nativeExecution: { runId: 'chapter:read-parent', nodeId: 'plan-review', attempt: 1 },
  },
}));
vi.mock('../../../../agent/src/runtime/chainNodeScope', () => ({
  currentChainNodeScope: () => ({
    ...scope.current,
    chainNodeId: scope.current.nativeExecution.nodeId,
  }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: Record<string, unknown>) => ({ ...ref, protocol: 'openai-compatible' }),
    handleGenerateText: async () => {
      throw new Error('real transport forbidden');
    },
    handleGenerateTextStream: async () => {
      throw new Error('real transport forbidden');
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));

import { setTaskSlotResolver } from '@closure/desktop-agent';
import {
  createNativeChapterOperation,
  NATIVE_CHAPTER_SOURCE_BASIS,
} from '../../../../agent/src/nodes/native-chapter-operation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { chapterReadHandler } from '../../main/ipc/toolHandlers/chapterHandlers';
import { computeRunBudgetRequestAmount } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { rmBestEffort } from './piDurableFixture';

const root = mkdtempSync(join(tmpdir(), 'configured-read-hold-'));
const hosts: ClosureDialogueHost[] = [];
const chapterRead = {
  id: 'chapter_read',
  description: 'read prior chapter',
  parametersJson: {
    type: 'object',
    properties: { chapterId: { type: 'string' } },
    required: ['chapterId'],
    additionalProperties: false,
  },
  manifestRevision: 'read-hold-v1',
};
const writer = { keyId: 'writer', modelId: 'writer-native' };
const reviewer = { keyId: 'review', modelId: 'review-native' };
const signal = () => new AbortController().signal;

function withDb<T>(project: string, run: (db: Database.Database) => T): T {
  const db = new Database(join(project, '.closure', 'runtime', 'pi-durable.sqlite'));
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function sourcePorts(host: ClosureDialogueHost): NativeDialoguePorts {
  return {
    ...host.ports,
    createNativeChapterSourceValidator: async (source) =>
      createNativeChapterSourceValidator({
        ...source,
        readOriginalSourceRevisions: (input) =>
          host.ports.readNativeOperationSourceRevisions!(input),
        readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
      }),
  };
}

async function fixture(name: string) {
  const project = join(root, name);
  mkdirSync(join(project, 'chapters'), { recursive: true });
  writeFileSync(
    join(project, 'project.yaml'),
    JSON.stringify({ meta: { theme: 'fixture' }, novel: { chapters: [], story_decisions: [] } }),
  );
  const priorPath = join(project, 'chapters', 'prior-1.md');
  writeFileSync(priorPath, '\uFEFF前章事实\r\n');
  const rawSha = createHash('sha256').update(readFileSync(priorPath)).digest('hex');
  scope.current = {
    projectPath: project,
    parentSessionId: 'read-parent',
    nativeExecution: { runId: 'chapter:read-parent', nodeId: 'plan-review', attempt: 1 },
  };
  setTaskSlotResolver((slot) => ({
    ...(slot === 'writer-draft' ? writer : reviewer),
    thinking: 'off',
  }));
  const capture = captureNativeOperation(
    {
      projectPath: project,
      roles: {
        'plan-review': { slot: 'plan-review', maxOutputTokens: 64 },
        'writer-draft': {
          slot: 'writer-draft',
          maxOutputTokens: 128,
          toolCandidates: [chapterRead],
          permissionMode: 'readonly',
          maxRounds: 3,
        },
      },
      runPlan: { planId: 'read-original-plan' },
    },
    () => ({ ceilingTokens: 4096 }),
  );
  const calls: GatewayDispatchCall[] = [];
  const confirmedBeforeFollowup: unknown[] = [];
  let writerCalls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      await currentNativePreparationContext()?.assertCurrent();
      calls.push(call);
      const tool = call.payload.ref.keyId === writer.keyId && writerCalls++ === 0;
      if (call.payload.ref.keyId === writer.keyId && !tool) {
        confirmedBeforeFollowup.push(
          ...withDb(project, (db) =>
            db
              .prepare(
                "SELECT status,evidence_json FROM closure_pi_occurrences WHERE origin='native-operation-tool'",
              )
              .all(),
          ),
        );
      }
      return {
        model: call.payload.ref.modelId,
        text: tool ? '' : 'answer',
        finishReason: tool ? 'tool_use' : 'stop',
        ...(tool
          ? {
              toolCalls: [
                {
                  id: 'read-prior',
                  name: 'chapter_read',
                  arguments: JSON.stringify({ chapterId: 'prior-1' }),
                },
              ],
            }
          : {}),
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  for (const model of [writer, reviewer])
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'configured-read-fixture',
      contextWindow: 256,
      maxOutputTokens: 256,
    });
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([writer, reviewer]),
    projectPath: project,
    actor: 'read-hold-fixture',
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 4096 }) },
  });
  hosts.push(host);
  const run = createNativeChapterOperation({
    ports: sourcePorts(host),
    projectPath: project,
    parentSessionId: 'read-parent',
    artifacts: {
      chapter_brief_input: { episodeId: 'episode-1' },
      episode_outlines: [{ id: 'episode-1' }],
      scene_graph: { nodes: [] },
      [NATIVE_CHAPTER_SOURCE_BASIS]: {
        version: 1,
        project: readNativeChapterProjectDocument(project),
        style: { state: 'absent' },
        world: { state: 'absent' },
        priorChapters: [],
      },
    },
    control: { capture },
    resuming: false,
  });
  await run.generate(
    [{ id: 'projection', role: 'user', content: 'review', createdAt: 1 }],
    'review system',
    [],
    signal(),
    { taskType: 'plan-review', invocation: { key: 'plan', attempt: 1 } },
  );
  scope.current.nativeExecution.nodeId = 'draft-writer-agent';
  return { project, priorPath, rawSha, host, run, calls, confirmedBeforeFollowup };
}

afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
});
afterAll(() => rmBestEffort(root));

describe('configured read original domain and hold qualification', () => {
  it('uses the uncapped original domain reservation while preserving readonly role wire cap and confirmed read before followup', async () => {
    const f = await fixture('valid');
    const operation = await f.run.child('writer-draft');
    let readIO = 0;
    const result = await f.host.ports.runNativeChild(
      {
        childSessionId: 'writer-read',
        parentSessionId: 'read-parent',
        projectPath: f.project,
        role: 'draft-writer-agent',
        requestId: 'writer-read-turn',
        systemPrompt: 'read prior chapter',
        taskPrompt: 'read and write',
        tools: [chapterRead],
        toolCandidates: [chapterRead],
        resolveTools: () => [chapterRead],
        permissionMode: 'readonly',
        abort: signal(),
        maxRounds: 3,
        operation,
      },
      async (call) => {
        await call.nativeOccurrence!.assertCurrent();
        readIO++;
        return chapterReadHandler({
          params: { chapterId: 'prior-1' },
          projectDir: f.project,
          sessionId: 'read-fixture',
          abort: signal(),
        });
      },
    );
    expect(result.status).toBe('completed');
    expect(readIO).toBe(1);
    expect(f.calls).toHaveLength(3);
    expect(f.calls.map((call) => call.payload.request.maxTokens)).toEqual([64, 128, 128]);
    const facts = withDb(f.project, (db) => ({
      bindings: (
        db.prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid').all() as {
          binding_json: string;
        }[]
      ).map((row) => JSON.parse(row.binding_json)),
      holds: (
        db
          .prepare(
            "SELECT outcome_json FROM closure_pi_attempts WHERE status='settled' ORDER BY rowid",
          )
          .all() as { outcome_json: string }[]
      ).map((row) => JSON.parse(row.outcome_json).runBudget),
    }));
    expect(facts.bindings).toHaveLength(2);
    for (const binding of facts.bindings) {
      expect(binding.runBudget).not.toHaveProperty('outputCapTokens');
      expect(binding.runBudget).toMatchObject({
        ceilingTokens: 4096,
        sourceRef: 'read-original-plan',
      });
    }
    expect(new Set(facts.bindings.map((binding) => binding.runBudget.budgetRef)).size).toBe(1);
    expect(facts.holds).toHaveLength(3);
    for (const hold of facts.holds)
      expect(hold).toMatchObject({
        reservedTokens: 512,
        settledTokens: 10,
        bound: { requestAmount: 512 },
      });
    expect(f.confirmedBeforeFollowup).toHaveLength(1);
    expect(f.confirmedBeforeFollowup[0]).toMatchObject({ status: 'confirmed' });
    const receipts = await f.host.ports.readNativeOperationSourceReceipts!({
      operation: f.run.operation!,
    });
    expect(receipts).toContainEqual(
      expect.objectContaining({
        kind: 'native-chapter-source-read',
        read: expect.objectContaining({ chapterId: 'prior-1', sha256: f.rawSha }),
      }),
    );
  });

  it.each(['bad-reservation', 'missing-hold', 'unknown-hold'] as const)(
    'completes under observational budget (1f06a0fa) when %s is mutated on a prior attempt without corrupting chapter bytes',
    async (damage) => {
      const f = await fixture(damage);
      const operation = await f.run.child('writer-draft');
      let readIO = 0;
      let damaged = false;
      const result = await f.host.ports.runNativeChild(
        {
          childSessionId: 'writer-read',
          parentSessionId: 'read-parent',
          projectPath: f.project,
          role: 'draft-writer-agent',
          requestId: 'writer-read-turn',
          systemPrompt: 'read prior chapter',
          taskPrompt: 'read and write',
          tools: [chapterRead],
          toolCandidates: [chapterRead],
          resolveTools: () => [chapterRead],
          permissionMode: 'readonly',
          abort: signal(),
          maxRounds: 3,
          operation,
        },
        async (call) => {
          const context = call.nativeOccurrence! as typeof call.nativeOccurrence & {
            generationTaskId: number;
            conversationId: string;
          };
          withDb(f.project, (db) => {
            const rows = db
              .prepare(
                "SELECT attempt_id,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND status!='denied'",
              )
              .all(context.conversationId, String(context.generationTaskId)) as {
              attempt_id: string;
              outcome_json: string;
            }[];
            expect(rows).toHaveLength(1);
            const outcome = JSON.parse(rows[0].outcome_json);
            if (damage === 'bad-reservation') {
              outcome.runBudget.reservedTokens++;
              outcome.runBudget.bound.requestAmount++;
            }
            if (damage === 'missing-hold') delete outcome.runBudget;
            db.prepare(
              'UPDATE closure_pi_attempts SET outcome_json=?,status=? WHERE attempt_id=?',
            ).run(
              JSON.stringify(outcome),
              damage === 'unknown-hold' ? 'unknown' : 'settled',
              rows[0].attempt_id,
            );
            damaged = true;
          });
          await context.assertCurrent();
          readIO++;
          return chapterReadHandler({
            params: { chapterId: 'prior-1' },
            projectDir: f.project,
            sessionId: 'read-fixture',
            abort: signal(),
          });
        },
      );
      expect(damaged).toBe(true);
      expect(readIO).toBe(damage === 'bad-reservation' ? 1 : 0);
      expect(result.status).toBe('completed');
    },
  );

  it('retains the smaller explicit domain cap calculation and rejects capped configured root before child provider I/O', async () => {
    expect(
      computeRunBudgetRequestAmount(
        {
          version: 1,
          provenance: 'configured-read-fixture',
          contextWindow: 256,
          maxOutputTokens: 256,
        },
        32,
      ),
    ).toBe(288);
    const f = await fixture('explicit-domain-cap');
    withDb(f.project, (db) => {
      const rows = db
        .prepare('SELECT conversation_id,request_id,binding_json FROM closure_pi_bindings')
        .all() as { conversation_id: string; request_id: string; binding_json: string }[];
      expect(rows).toHaveLength(1);
      const binding = JSON.parse(rows[0].binding_json);
      binding.runBudget.outputCapTokens = 32;
      db.prepare(
        'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
      ).run(JSON.stringify(binding), rows[0].conversation_id, rows[0].request_id);
    });
    const operation = await f.run.child('writer-draft');
    let readIO = 0;
    const result = await f.host.ports.runNativeChild(
      {
        childSessionId: 'writer-read',
        parentSessionId: 'read-parent',
        projectPath: f.project,
        role: 'draft-writer-agent',
        requestId: 'writer-read-turn',
        systemPrompt: 'read prior chapter',
        taskPrompt: 'read and write',
        tools: [chapterRead],
        toolCandidates: [chapterRead],
        resolveTools: () => [chapterRead],
        permissionMode: 'readonly',
        abort: signal(),
        maxRounds: 3,
        operation,
      },
      async () => {
        readIO++;
        throw new Error('capped root must refuse before read callback');
      },
    );
    if (result.status !== 'error') throw new Error('capped root must return native refusal');
    expect(result.error).toContain('native-operation-domain-unsupported');
    expect(readIO).toBe(0);
    expect(f.calls).toHaveLength(1);
  });
});
