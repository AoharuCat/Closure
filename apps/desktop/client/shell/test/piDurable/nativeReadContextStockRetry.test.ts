import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  episodeOutlinesSchema,
  type NativeReadContextQuestion,
  type PiNativeOneShotResult,
  type PiNativeToolCall,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: () => {
      throw new Error('use the finite fixture resolver');
    },
    handleGenerateText: () => {
      throw new Error('external model forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('external model forbidden');
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { qualifyNativeConfiguredRoleToolProducer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';

const model = { keyId: 'TEST-post-retry-local', modelId: 'finite-native' };
const tools: PiNativeToolSpec[] = [
  {
    id: 'ask_author',
    description: 'Choose the actual native read scope',
    parametersJson: { type: 'object' },
  },
  {
    id: 'scene_graph_read',
    description: 'Read under the answered native scope',
    parametersJson: { type: 'object' },
  },
];
const params = {
  question: 'TEST author scope?',
  readContextChoices: [
    {
      episodeId: 'TEST-episode',
      selection: {
        version: 1 as const,
        hBoundary: 'whole-book-author-plan' as const,
        pov: 'author' as const,
      },
    },
  ],
};
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const occurrence = (call: PiNativeToolCall) => ({
  kind: 'live-tool' as const,
  sourceMessageId: call.sourceMessageId,
  callId: call.callId,
  callIndex: call.callIndex,
  toolName: call.toolName,
});
type Attempt = {
  attempt_id: string;
  task_id: string;
  carrier_attempt: number;
  status: string;
  outcome_json: string;
  usage_json: string | null;
  settled_at_ms: number | null;
};
let identicalSource: Buffer | undefined;

function prepareProject(root: string) {
  if (!identicalSource) {
    const doc = createEmptyProjectDocument('TEST isolated read qualification');
    doc.episode_outlines = episodeOutlinesSchema.parse([
      { id: 'TEST-episode', index: 0, title: 'TEST chapter', chapterId: 'TEST-chapter' },
    ]);
    doc.novel = {
      chapters: [{ id: 'TEST-chapter', title: 'TEST chapter', sort_order: 0, sections: [] }],
    };
    saveProject(root, doc);
    identicalSource = readFileSync(join(root, 'project.yaml'));
  } else writeFileSync(join(root, 'project.yaml'), identicalSource);
  mkdirSync(join(root, 'chapters'));
  writeFileSync(join(root, 'chapters/TEST-chapter.md'), 'TEST unchanged prose.');
}

async function arm(retry: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'TEST-post-retry-read-'));
  let host: ClosureDialogueHost | undefined;
  try {
    allowPath(root);
    prepareProject(root);
    const beforeSource = readFileSync(join(root, 'project.yaml'));
    let parentDispatches = 0,
      childDispatches = 0;
    let readProduced = false;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        if (!call.payload.request.tools?.length) {
          childDispatches++;
          if (childDispatches !== 1 || retry) throw new Error('unexpected paid-child dispatch');
          return {
            model: model.modelId,
            text: 'TEST paid nominal child.',
            finishReason: 'stop',
            usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
          };
        }
        parentDispatches++;
        if (parentDispatches === 1)
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [
              { id: 'TEST-scope', name: 'ask_author', arguments: JSON.stringify(params) },
            ],
            usage: { promptTokens: 11, completionTokens: 3, totalTokens: 14 },
          };
        if (retry && parentDispatches === 2) throw new Error('synthetic 503 service overloaded');
        if (!readProduced) {
          readProduced = true;
          return {
            model: model.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [
              { id: 'TEST-read', name: 'scene_graph_read', arguments: '{"authorPlans":true}' },
            ],
            usage: { promptTokens: 13, completionTokens: 3, totalTokens: 16 },
          };
        }
        if (parentDispatches !== (retry ? 4 : 3))
          throw new Error('unexpected extra parent dispatch');
        return {
          model: model.modelId,
          text: 'TEST finished.',
          finishReason: 'stop',
          usage: { promptTokens: 17, completionTokens: 3, totalTokens: 20 },
        };
      },
    });
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'TEST synthetic finite native declaration',
      contextWindow: 100000,
      maxOutputTokens: 4096,
    });
    host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      resolveExternalModel: finiteHttpModelResolver([model]),
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    const currentHost = host;
    const operation = {
      projectPath: root,
      sessionId: 'TEST-session',
      originalRequestId: 'TEST-original',
    };
    const capture = captureNativeAuthorOperation(
      {
        projectPath: root,
        permissionMode: 'discussion',
        tools,
        roleToolCandidates: { 'skill-instruction': tools },
      },
      { planId: 'TEST-plan' },
      () => ({ ceilingTokens: 1000000 }),
    );
    const withDb = <T>(use: (db: Database.Database) => T): T => {
      const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
      try {
        return use(db);
      } finally {
        db.close();
      }
    };
    let question: NativeReadContextQuestion | undefined;
    let callbackError: unknown;
    let evidence: Record<string, unknown> | undefined;
    let retainedUnknown: Attempt | undefined;
    const result = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: operation.sessionId,
        requestId: operation.originalRequestId,
        userContent: 'TEST original, unchanged between arms.',
        permissionMode: 'discussion',
        modelRef: model,
        tools,
        operationCapture: capture,
        runPlan: { planId: 'TEST-plan' },
        maxRounds: 3,
        toolErrorPolicy: 'three-consecutive-all-error-rounds',
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        try {
          if (call.toolName === 'ask_author') {
            question = await currentHost.ports.publishNativeReadContextQuestion!({
              operation,
              toolOccurrence: occurrence(call),
              params: call.args,
              questionId: 'TEST-read-question',
              choices: params.readContextChoices,
            });
            const answer = {
              kind: 'candidate' as const,
              index: 0,
              text: question.candidates[0].headline,
            };
            await currentHost.ports.answerNativeReadContextQuestion!({
              projectPath: root,
              sessionId: operation.sessionId,
              ref: question.ref,
              answer,
            });
            return {
              output: 'TEST actual native question answered.',
              metadata: { authorAnswer: answer },
            };
          }
          expect(call.toolName).toBe('scene_graph_read');
          expect(call.callId).toBe('TEST-read');
          expect(question).toBeDefined();
          const facts = withDb((db) => {
            const record = (table: string, id: number) =>
              JSON.parse(
                (db.prepare(`SELECT record FROM ${table} WHERE id=?`).get(id) as { record: string })
                  .record,
              );
            const assistant = record('entries', Number(call.sourceMessageId.slice(3)));
            const generation = record('tasks', assistant.byTaskId);
            const memo = generation.memos[PREPARATION_ORIGIN_MEMO];
            expect(Object.keys(memo)).toHaveLength(6);
            expect(memo.kind).toBeUndefined();
            const owned = db
              .prepare(
                "SELECT record FROM tasks WHERE json_extract(record,'$.owner')=? AND json_extract(record,'$.input.callId')=?",
              )
              .all(generation.id, call.callId) as { record: string }[];
            expect(owned).toHaveLength(1);
            const tool = JSON.parse(owned[0].record);
            expect(tool).toMatchObject({
              owner: generation.id,
              input: { assistant: assistant.id, callId: call.callId },
              state: { status: 'running' },
            });
            expect(generation).toMatchObject({
              state: { status: 'waiting', checkpoint: { phase: 'tools', assistant: assistant.id } },
            });
            const submission = JSON.parse(
              (
                db
                  .prepare(
                    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                  )
                  .get(assistant.conversationId, operation.originalRequestId) as {
                  record: string;
                }
              ).record,
            );
            const producer = qualifyNativeConfiguredRoleToolProducer({
              conversationId: String(assistant.conversationId),
              originalRequestId: operation.originalRequestId,
              occurrence: occurrence(call),
              submission,
              inputEntry: record('entries', submission.entry),
              assistant,
              generation,
              tools: generation.state.checkpoint.tools.map((id: number) => record('tasks', id)),
            });
            expect(producer).toMatchObject({
              taskId: generation.id,
              toolTaskId: tool.id,
              submissionId: submission.id,
            });
            const attempts = db
              .prepare(
                "SELECT * FROM closure_pi_attempts WHERE task_id=? AND status!='denied' ORDER BY carrier_attempt",
              )
              .all(String(generation.id)) as Attempt[];
            expect(attempts).toHaveLength(retry ? 2 : 1);
            expect(attempts.at(-1)!.status).toBe('settled');
            expect(JSON.parse(attempts.at(-1)!.outcome_json).runBudget.settledTokens).toBe(16);
            if (retry) {
              retainedUnknown = attempts[0];
              expect(retainedUnknown.status).toBe('unknown');
              expect(retainedUnknown.settled_at_ms).not.toBeNull();
              expect(retainedUnknown.usage_json).toBeNull();
              const unknown = JSON.parse(retainedUnknown.outcome_json);
              expect(unknown.runBudget.reservedTokens).toBe(104096);
              expect(unknown.runBudget.settledTokens).toBeUndefined();
              expect(unknown.nativeInputOrigin).toEqual(
                JSON.parse(attempts[1].outcome_json).nativeInputOrigin,
              );
              const errors = db
                .prepare(
                  "SELECT record FROM entries WHERE json_extract(record,'$.byTaskId')=? AND json_extract(record,'$.model[0].stopReason')='error'",
                )
                .all(generation.id) as { record: string }[];
              expect(errors).toHaveLength(1);
              expect(isRetryableAssistantError(JSON.parse(errors[0].record).model[0])).toBe(true);
            }
            const binding = (
              db
                .prepare(
                  'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                )
                .get(String(assistant.conversationId), operation.originalRequestId) as {
                binding_json: string;
              }
            ).binding_json;
            return {
              assistantId: assistant.id,
              generationId: generation.id,
              toolId: tool.id,
              attempts,
              binding,
              question: question!.ref,
            };
          });
          const local = await currentHost.ports.readNativeReadContext!({
            ...operation,
            source: 'ordinary',
            episodeId: 'TEST-episode',
            toolOccurrence: occurrence(call),
          });
          expect(local).toMatchObject({
            status: 'qualified',
            context: {
              originalRequestId: operation.originalRequestId,
              target: { episodeId: 'TEST-episode' },
              h: { kind: 'whole-book-author-plan' },
              pov: { kind: 'author' },
              t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
              provenance: { source: 'native-question', questionEntryId: question!.ref.entryId },
            },
          });
          const foreign = await currentHost.ports.readNativeReadContext!({
            ...operation,
            source: 'ordinary',
            toolOccurrence: { ...occurrence(call), callId: 'TEST-foreign-call' },
          });
          expect(foreign).toMatchObject({ status: 'unavailable', reason: 'producer-unavailable' });
          const stale = await currentHost.ports.readNativeReadContext!({
            ...operation,
            source: 'ordinary',
            toolOccurrence: occurrence(call),
            expectedContextSha256: '0'.repeat(64),
          });
          expect(stale).toMatchObject({ status: 'unavailable', reason: 'source-changed' });
          const beforeChild = childDispatches;
          let paidError: string | null = null;
          let paidChild: PiNativeOneShotResult | undefined;
          try {
            paidChild = await currentHost.ports.runNativeOneShot({
              projectPath: root,
              source: 'doc-summary',
              invocationKey: 'TEST-paid-probe',
              attempt: 1,
              userContent: 'TEST finite paid nominal.',
              modelRef: model,
              maxOutputTokens: 64,
              origin: {
                sessionId: operation.sessionId,
                originalRequestId: operation.originalRequestId,
                requireNativeParent: true,
                toolOccurrence: occurrence(call),
              },
              runPlan: { planId: 'TEST-plan' },
              abort: new AbortController().signal,
            });
          } catch (error) {
            paidError = error instanceof Error ? error.message : String(error);
          }
          expect(paidError).toBe(retry ? 'native-one-shot-original-attempt-unsettled' : null);
          if (retry) expect(paidChild).toBeUndefined();
          else {
            expect(paidChild).toMatchObject({
              content: 'TEST paid nominal child.',
              modelRef: model,
              replayed: false,
            });
            expect(paidChild!.nativeEntryId).toMatch(/^[1-9][0-9]*$/);
          }
          expect(childDispatches - beforeChild).toBe(retry ? 0 : 1);
          if (retainedUnknown)
            expect(
              withDb((db) =>
                db
                  .prepare('SELECT * FROM closure_pi_attempts WHERE attempt_id=?')
                  .get(retainedUnknown!.attempt_id),
              ),
            ).toEqual(retainedUnknown);
          expect(readFileSync(join(root, 'project.yaml'))).toEqual(beforeSource);
          expect(
            withDb(
              (db) =>
                (
                  db
                    .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
                    .get(operation.originalRequestId) as { binding_json: string }
                ).binding_json,
            ),
          ).toBe(facts.binding);
          evidence = {
            arm: retry ? 'unknown-then-settled' : 'settled-only',
            sourceSha256: sha(beforeSource),
            currentLocator: occurrence(call),
            currentProducer: {
              generation: facts.generationId,
              assistant: facts.assistantId,
              tool: facts.toolId,
            },
            question: facts.question,
            producerQualification: {
              branch: 'configured-role',
              passed: true,
              preparationMemoFields: 6,
              preparationKind: null,
            },
            local,
            foreign,
            stale,
            paidError,
            paidDispatchDelta: childDispatches - beforeChild,
            currentAttemptStatuses: facts.attempts.map((row) => row.status),
            unknown: retainedUnknown
              ? {
                  sha256: sha(JSON.stringify(retainedUnknown)),
                  reservedTokens: 104096,
                  settledTokensPresent: false,
                  unchanged: true,
                }
              : null,
            sdkRetryableActualError: retry ? true : null,
            sourceAndOriginalBindingUnchanged: true,
          };
          return { output: JSON.stringify(local), isError: false };
        } catch (error) {
          callbackError = error;
          throw error;
        }
      },
    );
    if (callbackError) throw callbackError;
    // 1f06a0fa / pi-durable round accounting counts completed tool rounds (not transient retried 503 attempts),
    // so both arms complete within maxRounds=3 while retry still retains the unknown failed attempt and blocks paid children.
    expect(result.status, JSON.stringify(result)).toBe('completed');
    expect(parentDispatches).toBe(retry ? 4 : 3);
    expect(childDispatches).toBe(retry ? 0 : 1);
    expect(evidence).toBeDefined();
    if (retainedUnknown)
      expect(
        withDb((db) =>
          db
            .prepare('SELECT * FROM closure_pi_attempts WHERE attempt_id=?')
            .get(retainedUnknown!.attempt_id),
        ),
      ).toEqual(retainedUnknown);
    process.stdout.write(
      `TEST_NATIVE_READ_CONTEXT_RETRY_FIX ${JSON.stringify({
        ...evidence,
        parentDispatches,
        childDispatches,
        turnStatus: result.status,
        usageLabel: 'synthetic finite gateway reports; actual native attempt accounting',
        r9Attribution: false,
      })}\n`,
    );
  } finally {
    try {
      await host?.close();
    } finally {
      revokePath(root);
      rmBestEffort(root);
    }
  }
}

it('qualifies the settled-only current local read and its nominal paid child', async () => {
  await arm(false);
});
it('qualifies the post-retry local read while retaining unknown cost and refusing its paid child', async () => {
  await arm(true);
});

it('keeps the actual workbench supplement as current input and refuses an older answered scope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'TEST-read-workbench-input-'));
  const abort = new AbortController();
  let resume!: () => void, entered!: () => void;
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let host: ClosureDialogueHost | undefined;
  let pending: ReturnType<ClosureDialogueHost['ports']['runNativeTurn']> | undefined;
  try {
    allowPath(root);
    prepareProject(root);
    let dispatches = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        dispatches++;
        const base = {
          model: model.modelId,
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
        if (dispatches === 1)
          return {
            ...base,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'TEST-workbench-question',
                name: 'ask_author',
                arguments: JSON.stringify(params),
              },
            ],
          };
        if (dispatches === 2) {
          entered();
          await held;
          return { ...base, text: 'TEST root answer.', finishReason: 'stop' };
        }
        if (dispatches === 3)
          return {
            ...base,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'TEST-workbench-read',
                name: 'scene_graph_read',
                arguments: '{"authorPlans":true}',
              },
            ],
          };
        if (dispatches === 4)
          return { ...base, text: 'TEST supplement answered.', finishReason: 'stop' };
        throw new Error('unexpected supplemental dispatch');
      },
    });
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'TEST synthetic workbench declaration',
      contextWindow: 100000,
      maxOutputTokens: 4096,
    });
    host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      resolveExternalModel: finiteHttpModelResolver([model]),
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    const currentHost = host;
    const operation = {
      projectPath: root,
      sessionId: 'TEST-workbench',
      originalRequestId: 'TEST-workbench-original',
    };
    const capture = captureNativeAuthorOperation(
      { projectPath: root, permissionMode: 'discussion', tools, roleToolCandidates: {} },
      { planId: 'TEST-workbench-plan' },
      () => ({ ceilingTokens: 1000000 }),
    );
    let callbackError: unknown;
    let currentInput: number | undefined;
    let localStatus: unknown;
    pending = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: operation.sessionId,
        requestId: operation.originalRequestId,
        userContent: 'TEST original author input.',
        permissionMode: 'discussion',
        modelRef: model,
        tools,
        operationCapture: capture,
        runPlan: { planId: 'TEST-workbench-plan' },
        maxRounds: 4,
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async (call) => {
        try {
          if (call.toolName === 'ask_author') {
            const question = await currentHost.ports.publishNativeReadContextQuestion!({
              operation,
              toolOccurrence: occurrence(call),
              params: call.args,
              questionId: 'TEST-workbench-scope',
              choices: params.readContextChoices,
            });
            const answer = {
              kind: 'candidate' as const,
              index: 0,
              text: question.candidates[0].headline,
            };
            await currentHost.ports.answerNativeReadContextQuestion!({
              projectPath: root,
              sessionId: operation.sessionId,
              ref: question.ref,
              answer,
            });
            return { output: 'TEST answered original scope.', metadata: { authorAnswer: answer } };
          }
          const db = new Database(join(root, '.closure/runtime/pi-durable.sqlite'), {
            readonly: true,
          });
          try {
            const record = (table: string, id: number) =>
              JSON.parse(
                (db.prepare(`SELECT record FROM ${table} WHERE id=?`).get(id) as { record: string })
                  .record,
              );
            const assistant = record('entries', Number(call.sourceMessageId.slice(3)));
            const generation = record('tasks', assistant.byTaskId);
            expect(generation.memos[PREPARATION_ORIGIN_MEMO].kind).toBe('generic');
            const submission = JSON.parse(
              (
                db
                  .prepare(
                    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                  )
                  .get(assistant.conversationId, operation.originalRequestId) as {
                  record: string;
                }
              ).record,
            );
            const rows = db
              .prepare(
                "SELECT outcome_json FROM closure_pi_attempts WHERE task_id=? AND phase='generation' AND status='settled'",
              )
              .all(String(generation.id)) as { outcome_json: string }[];
            expect(rows).toHaveLength(1);
            const origin = JSON.parse(rows[0].outcome_json).workbenchInputOrigin;
            expect(
              origin.inputs.map((item: { submissionId: number }) => item.submissionId),
            ).toEqual(generation.memos[PREPARATION_ORIGIN_MEMO].inputs);
            currentInput = origin.inputs.at(-1).entryId;
            expect(currentInput).not.toBe(submission.entry);
            expect(record('entries', currentInput!).kind).toBe('closure.workbench-input');
          } finally {
            db.close();
          }
          localStatus = await currentHost.ports.readNativeReadContext!({
            ...operation,
            source: 'ordinary',
            toolOccurrence: occurrence(call),
          });
          expect(localStatus).toMatchObject({
            status: 'unavailable',
            reason: 'original-input-changed',
          });
          return { output: JSON.stringify(localStatus), isError: false };
        } catch (error) {
          callbackError = error;
          throw error;
        }
      },
    );
    await Promise.race([
      ready,
      pending.then((result) => {
        throw new Error(`supplement boundary missing: ${JSON.stringify(result)}`);
      }),
    ]);
    const target = await host.ports.readNativeWorkbenchTarget!({
      projectPath: root,
      sessionId: operation.sessionId,
    });
    expect(target).toBeDefined();
    const input = {
      id: 'TEST-actual-supplement',
      target: target!,
      text: 'TEST new author instruction changes the current input.',
    };
    expect(await host.ports.sendNativeWorkbenchMessage!(input)).toMatchObject({ state: 'queued' });
    resume();
    const result = await pending;
    if (callbackError) throw callbackError;
    expect(result.status, JSON.stringify(result)).toBe('completed');
    expect(dispatches).toBe(4);
    expect(currentInput).toBeDefined();
    expect(await host.ports.readNativeWorkbenchMessage!(input)).toMatchObject({
      state: 'responded',
    });
    process.stdout.write(
      `TEST_NATIVE_READ_CONTEXT_WORKBENCH ${JSON.stringify({ producerBranch: 'workbench', currentInput, localStatus, dispatches, syntheticUsage: true })}\n`,
    );
  } finally {
    resume();
    abort.abort();
    try {
      await pending;
    } finally {
      try {
        await host?.close();
      } finally {
        revokePath(root);
        rmBestEffort(root);
      }
    }
  }
});
