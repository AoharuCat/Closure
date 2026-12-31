// Native failed replies lost their explanation in the session projection; only exact raw anchors may restore display truth.
vi.mock('virtual:closure-i18n/manifest', () => ({
  availableLocales: ['zh-CN'],
  localeLoaders: {},
}));
import { describe, expect, it, vi } from 'vitest';
import type { PiNativeSessionHistoryResult } from '@closure/shared-contracts';
import { enrichNativeSessionPresentation } from '../main/ipc/nativeSessionPresentation';

const message = (nativeEntryId = '11', content = '', reasoning = '') => ({
  id: `pi@${nativeEntryId}`,
  nativeEntryId,
  role: 'assistant',
  content,
  reasoning,
  createdAt: 1,
});
const session = (messages = [message()]) => ({
  id: 'session-1',
  projectPath: 'fixture-project',
  messages,
  contextState: { compactionCount: 2 },
});
function page(
  entries: Array<{ entryId: string; raw: Record<string, unknown> }> = [],
  extra = {},
): PiNativeSessionHistoryResult {
  return { status: 'ok', sessionId: 'session-1', conversationId: '41', entries, ...extra };
}
const entry = (entryId = '11', stopReason = 'error', errorMessage = 'HTTP401 fixture') => ({
  entryId,
  raw: { model: [{ role: 'assistant', content: [], stopReason, errorMessage }] },
});

describe('current native history presentation', () => {
  it('restores each exact assistant requested/reported model after role changes without consulting current settings', async () => {
    const source = session([message('11', 'old model answer'), message('12', 'new model answer')]);
    const read = vi.fn(async () =>
      page([
        {
          entryId: '11',
          raw: {
            model: [
              {
                role: 'assistant',
                stopReason: 'stop',
                provider: 'key::bg::gen0123456789abcdef',
                model: 'first-model',
              },
            ],
          },
        },
        {
          entryId: '12',
          raw: {
            model: [
              {
                role: 'assistant',
                stopReason: 'stop',
                provider: 'key',
                model: 'haiku',
                responseModel: 'reported-glm',
                diagnostics: [
                  {
                    type: 'closure.external-usage',
                    details: {
                      modelIdentity: {
                        requestedModelId: 'haiku',
                        reportedModelIds: ['reported-glm'],
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      ]),
    );
    const view = await enrichNativeSessionPresentation(source, read);
    expect(view.messages.map((item) => item.generatedBy)).toEqual([
      { keyId: 'key', modelId: 'first-model' },
      { keyId: 'key', modelId: 'haiku', reportedModelIds: ['reported-glm'] },
    ]);
    expect(source.messages[0]).not.toHaveProperty('generatedBy');
  });
  it('restores failed empty and partial replies by exact entry, preserving original text and reasoning', async () => {
    const source = session([message(), message('12', 'partial body', 'partial reasoning')]);
    const result = await enrichNativeSessionPresentation(
      source,
      vi.fn(async () => page([entry(), entry('12')])),
    );
    expect(result.messages.map((m) => m.nativeOutcome)).toEqual([
      { status: 'failed', errorMessage: 'HTTP401 fixture' },
      { status: 'failed', errorMessage: 'HTTP401 fixture' },
    ]);
    expect(result.messages[1]).toMatchObject({
      nativeEntryId: '12',
      content: 'partial body',
      reasoning: 'partial reasoning',
    });
  });

  it('does not guess a failure from successful empty content or from an unrelated entry', async () => {
    const result = await enrichNativeSessionPresentation(
      session([message('11'), message('12')]),
      vi.fn(async () => page([entry('11', 'stop'), entry('99')])),
    );
    expect(result.messages[0].nativeOutcome).toBeUndefined();
    expect(result.messages[1].nativeOutcome).toEqual({
      status: 'unavailable',
      reason: 'entry-missing',
    });
  });

  it('follows only the witnessed opaque cursor and preserves session/conversation identity', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce(page([entry('99')], { nextCursor: 'opaque-older' }))
      .mockResolvedValueOnce(page([entry()]));
    const result = await enrichNativeSessionPresentation(session(), read);
    expect(read.mock.calls).toEqual([
      [{ projectPath: 'fixture-project', sessionId: 'session-1', limit: 100 }],
      [
        {
          projectPath: 'fixture-project',
          sessionId: 'session-1',
          limit: 100,
          cursor: 'opaque-older',
        },
      ],
    ]);
    expect(result.messages[0].nativeOutcome?.status).toBe('failed');
  });

  it.each([{ sessionId: 'foreign' }, { conversationId: 'foreign' }])(
    'discards earlier matches when a later witness changes: %j',
    async (witness) => {
      const read = vi
        .fn()
        .mockResolvedValueOnce(page([entry()], { nextCursor: 'older' }))
        .mockResolvedValueOnce(page([entry('12')], witness));
      const result = await enrichNativeSessionPresentation(
        session([message(), message('12')]),
        read,
      );
      expect(result.messages.map((m) => m.nativeOutcome)).toEqual(
        Array(2).fill({ status: 'unavailable', reason: 'witness-mismatch' }),
      );
    },
  );

  it('bounds reads to ten pages and reports unresolved anchors without reconstructing details', async () => {
    let index = 0;
    const read = vi.fn(async () => page([entry('99')], { nextCursor: `page-${++index}` }));
    const result = await enrichNativeSessionPresentation(session(), read);
    expect(read).toHaveBeenCalledTimes(10);
    expect(result.messages[0].nativeOutcome).toEqual({
      status: 'unavailable',
      reason: 'window-exhausted',
    });
  });

  it('rejects repeated cursors instead of looping or guessing a match', async () => {
    const read = vi.fn(async () => page([], { nextCursor: 'same' }));
    const result = await enrichNativeSessionPresentation(session(), read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.messages[0].nativeOutcome).toEqual({
      status: 'unavailable',
      reason: 'witness-mismatch',
    });
  });

  it.each([{ status: 'error', error: 'native-source-stale' }, { status: 'aborted' }] as const)(
    'keeps native read refusal unavailable: %j',
    async (refusal) => {
      const read = vi
        .fn()
        .mockResolvedValueOnce(page([entry()], { nextCursor: 'older' }))
        .mockResolvedValueOnce(refusal);
      const result = await enrichNativeSessionPresentation(
        session([message(), message('12')]),
        read,
      );
      expect(
        result.messages.every(
          (m) =>
            m.nativeOutcome?.status === 'unavailable' &&
            m.nativeOutcome.reason === 'history-unavailable',
        ),
      ).toBe(true);
    },
  );

  it('handles absent/read-failed history and missing raw assistant detail honestly', async () => {
    for (const read of [
      undefined,
      vi.fn(async () => {
        throw new Error('fixture read failure');
      }),
    ]) {
      expect(
        (await enrichNativeSessionPresentation(session(), read)).messages[0].nativeOutcome,
      ).toEqual({ status: 'unavailable', reason: 'history-unavailable' });
    }
    expect(
      (
        await enrichNativeSessionPresentation(
          session(),
          vi.fn(async () =>
            page([{ entryId: '11', raw: { model: [{ role: 'user', stopReason: 'error' }] } }]),
          ),
        )
      ).messages[0].nativeOutcome,
    ).toEqual({ status: 'unavailable', reason: 'entry-invalid' });
    expect(
      (
        await enrichNativeSessionPresentation(
          session(),
          vi.fn(async () => page([entry('11', 'error', '')])),
        )
      ).messages[0].nativeOutcome,
    ).toEqual({ status: 'failed' });
    expect(
      (
        await enrichNativeSessionPresentation(
          session(),
          vi.fn(async () => page([entry('11', 'aborted', '')])),
        )
      ).messages[0].nativeOutcome,
    ).toEqual({ status: 'aborted' });
  });

  it('clones the cache without changing model context, raw entries, or fixture native facts', async () => {
    const source = {
      ...session(),
      nativeFacts: {
        budget: { held: 1, settled: 2, unknown: 3 },
        authority: 'actor',
        cancelled: true,
        late: [4],
      },
    };
    const raw = page([entry()]);
    const before = structuredClone({ source, raw });
    const result = await enrichNativeSessionPresentation(
      source,
      vi.fn(async () => raw),
    );
    result.messages[0].content = 'view only';
    result.contextState.compactionCount = 99;
    expect({ source, raw }).toEqual(before);
    expect(source.messages[0]).not.toHaveProperty('nativeOutcome');
    const noNativeRead = vi.fn();
    await enrichNativeSessionPresentation(
      { ...source, messages: [{ role: 'assistant', content: '' }] },
      noNativeRead,
    );
    expect(noNativeRead).not.toHaveBeenCalled();
  });
});

function interruptedQuestionEntries() {
  return [
    {
      entryId: '10',
      raw: { conversationId: 41, model: [{ role: 'user', content: 'current task' }] },
    },
    {
      entryId: '11',
      raw: {
        conversationId: 41,
        byTaskId: 50,
        model: [
          {
            role: 'assistant',
            provider: 'original-cli-key',
            model: 'haiku',
            stopReason: 'toolUse',
            content: [
              {
                type: 'toolCall',
                id: 'owned-author-call',
                name: 'ask_author',
                arguments: {
                  question: 'Which path?',
                  candidates: [{ headline: 'First' }, { headline: 'Second' }],
                },
              },
            ],
          },
        ],
      },
    },
    {
      entryId: '12',
      raw: {
        conversationId: 41,
        byTaskId: 51,
        model: [
          {
            role: 'toolResult',
            toolCallId: 'owned-author-call',
            toolName: 'ask_author',
            isError: true,
          },
        ],
        presentationTask: {
          id: 51,
          conversationId: 41,
          owner: 50,
          kind: 'pi.tool',
          abortRequested: false,
          input: { assistant: 11, callId: 'owned-author-call' },
          state: {
            status: 'terminal',
            outcome: {
              status: 'failed',
              error: { message: 'Tool ask_author was interrupted and may have partially run' },
              result: { entryId: 12 },
            },
          },
        },
      },
    },
  ];
}
describe('cold interrupted native author cards', () => {
  it('reconstructs a passive card only from the committed owned call and interrupted task/result, with no grant', async () => {
    const entries = interruptedQuestionEntries();
    const before = structuredClone(entries);
    const view = await enrichNativeSessionPresentation(
      session(),
      vi.fn(async () => page(entries)),
    );
    expect(view.pendingQuestions).toEqual([
      {
        sessionId: 'session-1',
        questionId: 'native-recovery:51:12',
        question: 'Which path?',
        candidates: [{ headline: 'First' }, { headline: 'Second' }],
        projectPath: 'fixture-project',
        createdAt: 0,
        nativeRecovery: {
          kind: 'interrupted-native-question',
          reference: {
            sourceAssistantEntryId: '11',
            toolCallId: 'owned-author-call',
            originalToolTaskId: '51',
            resultEntryId: '12',
          },
        },
      },
    ]);
    expect(entries).toEqual(before);
    expect(view.pendingQuestions?.[0]).not.toHaveProperty('grant');
  });
  it.each(['cancelled', 'answered', 'newer-user', 'foreign-owner', 'wrong-call'] as const)(
    'does not offer an expired or unowned question: %s',
    async (invalid) => {
      const entries = interruptedQuestionEntries();
      const task = entries[2].raw.presentationTask!;
      const result = entries[2].raw.model[0] as { toolCallId?: string; details?: unknown };
      if (invalid === 'cancelled') task.abortRequested = true;
      if (invalid === 'answered')
        result.details = { authorAnswer: { kind: 'write', text: 'already answered' } };
      if (invalid === 'newer-user')
        entries.push({
          entryId: '13',
          raw: { conversationId: 41, model: [{ role: 'user', content: 'new task' }] },
        });
      if (invalid === 'foreign-owner') task.owner = 99;
      if (invalid === 'wrong-call') result.toolCallId = 'foreign';
      const view = await enrichNativeSessionPresentation(
        session(),
        vi.fn(async () => page(entries)),
      );
      expect(view.pendingQuestions).toBeUndefined();
    },
  );
});

// Actual native checkpoint fixture: SQLite backup preserves committed records
// before the first process closes. No entry/task/answer row is hand-written.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  episodeOutlinesSchema,
  recoveredAuthorQuestionRequestId,
  type ModelRef,
  type NativeReadContextQuestion,
  type PiNativeToolSpec,
  type NativeReadContextResolution,
  type PiNativeTurnResult,
} from '@closure/shared-contracts';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unused image');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({}),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('unused physical provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('unused physical provider');
  },
}));
vi.mock('../../../agent/src/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { readPackageBOrdinalDomainRegistrations } from '../main/narrativeTime/packageBOrdinalDomains';
import { askAuthorTool } from '../../../agent/src/tool/ask-author';
import { createQuestionChannel } from '../../../agent/src/runtime/questionChannel';
import { rmBestEffort } from './rmBestEffort';

it.each(['accepted', 'changed-registration', 'wrong-question-ref', 'cancelled'] as const)(
  'native cold ordinal recovery: %s',
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), 'native-ordinal-cold-'));
    allowPath(root);
    let host: ClosureDialogueHost | undefined;
    let originalRun: Promise<unknown> | undefined;
    const channel = createQuestionChannel();
    const abort = new AbortController();
    const resumedAbort = new AbortController();
    let resumedRun: Promise<PiNativeTurnResult> | undefined;
    let lastHistory: PiNativeSessionHistoryResult | undefined;
    let awaiting = 'original native question';
    const nativeEvents: unknown[] = [];
    const routes: unknown[] = [];
    const specs: PiNativeToolSpec[] = [
      { id: 'ask_author', description: 'Choose scope', parametersJson: { type: 'object' } },
      { id: 'query_story', description: 'Read scope', parametersJson: { type: 'object' } },
    ];
    const model = { keyId: 'owned', modelId: 'bounded' };
    const operation = {
      projectPath: root,
      sessionId: 'ordinal-cold',
      originalRequestId: 'original-ordinal-cold',
    };
    let stage: 'publish' | 'cold-driver' | 'resume' = 'publish';
    let published: NativeReadContextQuestion | undefined;
    let executions = 0;
    let resumedRead: NativeReadContextResolution | undefined;
    let dispatches = 0;
    try {
      const doc = createEmptyProjectDocument('Cold ordinal');
      doc.episode_outlines = episodeOutlinesSchema.parse([
        { id: 'ep-a', index: 0, title: 'Before', chapterId: 'first' },
        { id: 'ep-b', index: 1, title: 'Target', chapterId: 'target' },
      ]);
      doc.novel = {
        chapters: [
          { id: 'first', title: 'Before', sort_order: 0, sections: [] },
          { id: 'target', title: 'Target', sort_order: 1, sections: [] },
        ],
      };
      doc.scene_graph = {
        nodes: [],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 0,
        updatedBy: 'user',
        narrativeTime: {
          workId: doc.meta.id,
          revision: 'time-1',
          calendars: [],
          plans: [],
          anchors: [
            {
              anchorId: 'registration',
              revision: 'anchor-1',
              domain: { workId: doc.meta.id, domainId: 'actual-order', revision: 'domain-1' },
              original: { text: 'Author reference', unit: '步', precision: 'ordinal' },
              value: { kind: 'exact', tick: '77', quantum: '1' },
            },
          ],
        },
      };
      saveProject(root, doc);
      mkdirSync(path.join(root, 'chapters'));
      writeFileSync(path.join(root, 'chapters/first.md'), 'Earlier actual source.');
      ensureProject({
        name: doc.meta.name,
        type: 'novel',
        localFingerprint: path.resolve(root),
        path: path.resolve(root),
      });
      const registered = readPackageBOrdinalDomainRegistrations(root);
      expect(registered.registrations).toHaveLength(1);
      registered.assertSourcesCurrent();
      const choices = [
        {
          episodeId: 'ep-b',
          selection: {
            version: 1 as const,
            hBoundary: 'target-chapter' as const,
            pov: 'reader' as const,
            storyTime: 7,
          },
        },
        {
          episodeId: 'ep-b',
          selection: {
            version: 1 as const,
            hBoundary: 'target-chapter' as const,
            pov: 'reader' as const,
            ordinalDomainRef: registered.registrations[0],
            ordinalPoint: '9007199254740993',
          },
        },
      ];
      const params = { question: 'Choose registered ordinal scope', readContextChoices: choices };
      const generationTasks = new Map<string, Set<string>>();
      const gateway = createGatewayModels({
        gatewayDispatch: async (call) => {
          const preparation = call.native.preparation;
          if (!preparation || preparation.kind === 'compaction-summary')
            throw new Error('fixture requires an actual native generation witness');
          const witness = preparation.witness;
          expect(witness).toMatchObject({ projectPath: root, phase: 'generation' });
          const original = await host!.readSessionPresentationHistory({
            projectPath: root,
            sessionId: operation.sessionId,
            limit: 100,
          });
          if (original.status !== 'ok') throw new Error(JSON.stringify(original));
          const sessionId =
            witness.conversationId === original.conversationId
              ? operation.sessionId
              : 'cold-driver';
          if (sessionId === 'cold-driver') {
            const driver = await host!.readSessionPresentationHistory({
              projectPath: root,
              sessionId,
              limit: 100,
            });
            expect(driver).toMatchObject({ status: 'ok', conversationId: witness.conversationId });
          }
          // Retries of the same native task keep its scripted reply. Other
          // conversations cannot consume this session's first generation reply.
          const key = `${witness.conversationId}:${stage}:${witness.phase}`;
          const tasks = generationTasks.get(key) ?? new Set<string>();
          tasks.add(witness.taskId);
          generationTasks.set(key, tasks);
          const firstTask = tasks.values().next().value === witness.taskId;
          const ask = sessionId === operation.sessionId && stage === 'publish' && firstTask;
          const read = sessionId === operation.sessionId && stage === 'resume' && firstTask;
          dispatches++;
          routes.push({ sessionId, stage, witness, ask, read });
          return {
            model: 'bounded',
            text: 'Controlled native fixture',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            finishReason: ask || read ? 'tool_use' : 'stop',
            ...(ask || read
              ? {
                  toolCalls: [
                    {
                      id: ask ? 'ordinal-cold-ask' : 'ordinal-cold-read',
                      name: ask ? 'ask_author' : 'query_story',
                      arguments: JSON.stringify(ask ? params : { query: 'before' }),
                    },
                  ],
                }
              : {}),
          };
        },
      });
      for (const key of ['owned', 'default'])
        gateway.setModelHardLimits(key, key === 'owned' ? 'bounded' : 'default', {
          version: 1,
          provenance: 'owned-ordinal-cold',
          contextWindow: 32768,
          maxOutputTokens: 4096,
        });
      const capture = () =>
        captureNativeAuthorOperation(
          { projectPath: root, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
          { planId: 'owned' },
          () => ({ ceilingTokens: 1000000 }),
        );
      const options = {
        projectPath: root,
        gateway,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
      };
      host = await openClosureDialogueHost(options);
      const producer = host;
      originalRun = producer.ports.runNativeTurn(
        {
          projectPath: root,
          sessionId: operation.sessionId,
          requestId: operation.originalRequestId,
          userContent: 'Choose actual scope.',
          permissionMode: 'discussion',
          modelRef: model,
          tools: specs,
          operationCapture: capture(),
          runPlan: { planId: 'owned' },
          maxRounds: 3,
          abort: abort.signal,
          onEvent: (event) => nativeEvents.push({ sessionId: 'original', event }),
        },
        async (call) => {
          executions++;
          expect(call.toolName).toBe('ask_author');
          const occurrence = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          };
          return askAuthorTool.execute(params, {
            sessionId: operation.sessionId,
            projectPath: root,
            abort: abort.signal,
            nativeTurnReference: { ...operation, toolOccurrence: occurrence },
            questionChannel: channel,
            skillExecutor: {
              executeSkillByName: vi.fn(async () => {
                throw new Error('unused skill');
              }),
              runSubagent: vi.fn(async () => {
                throw new Error('unused child');
              }),
              runAgentWithExplicitSystem: vi.fn(async () => {
                throw new Error('unused child');
              }),
              runChapterChain: vi.fn(async () => {
                throw new Error('unused chain');
              }),
              publishReadContextQuestion: async (
                sessionId,
                operands,
                proposals,
                questionId,
                original,
              ) => {
                if (!original.toolOccurrence) throw new Error('missing actual occurrence');
                published = await producer.ports.publishNativeReadContextQuestion!({
                  operation: { ...operation, sessionId },
                  params: operands,
                  choices: proposals,
                  questionId,
                  toolOccurrence: original.toolOccurrence,
                });
                return published;
              },
            },
          });
        },
      );
      await vi.waitFor(() => expect(channel.listPending(operation.sessionId)).toHaveLength(1), {
        timeout: 30000,
      });
      const q = published!;
      expect(q.ordinalDomains).toEqual(registered.metadata);
      expect(q.choices).toEqual(choices);
      const nativeFile = path.join(root, '.closure/runtime/pi-durable.sqlite');
      const checkpoint = path.join(root, 'interrupted-checkpoint.sqlite');
      const checkpointDb = new Database(nativeFile);
      try {
        await checkpointDb.backup(checkpoint);
      } finally {
        checkpointDb.close();
      }
      // Dispose the first in-memory attempt, then reopen its exact consistent pre-answer checkpoint.
      channel.abortSession(operation.sessionId);
      await originalRun;
      await producer.close();
      host = undefined;
      copyFileSync(checkpoint, nativeFile);
      stage = 'cold-driver';
      host = await openClosureDialogueHost(options);
      const cold = host;
      // An ordinary admitted turn in a separate conversation enables the existing Harness scheduler.
      // Its unsafe-tool recovery writes the interruption outcome; no native row is synthesized here.
      await cold.ports.runNativeTurn(
        {
          projectPath: root,
          sessionId: 'cold-driver',
          requestId: 'drive-native-recovery',
          userContent: 'Complete the controlled driver.',
          permissionMode: 'discussion',
          modelRef: model,
          tools: [],
          operationCapture: captureNativeAuthorOperation(
            { projectPath: root, permissionMode: 'discussion', tools: [], roleToolCandidates: {} },
            { planId: 'owned' },
            () => ({ ceilingTokens: 1000000 }),
          ),
          runPlan: { planId: 'owned' },
          maxRounds: 2,
          abort: new AbortController().signal,
          onEvent: (event) => nativeEvents.push({ sessionId: 'driver', event }),
        },
        async () => {
          throw new Error('unsafe tool must not replay');
        },
      );
      const sourceId = q.ref;
      awaiting = 'original interrupted-tool follow-on generation terminal';
      const history = await vi.waitFor(
        async () => {
          const current = await cold.readSessionPresentationHistory({
            projectPath: root,
            sessionId: operation.sessionId,
            limit: 100,
          });
          lastHistory = current;
          if (current.status !== 'ok') throw new Error(JSON.stringify(current));
          expect(current.conversationId).toBe(q.ref.conversationId);
          const question = current.entries.find((entry) => entry.entryId === q.ref.entryId)!;
          const occurrence = (
            question.raw.data as { occurrence: { sourceMessageId: string; callId: string } }
          ).occurrence;
          const interrupted = current.entries.find((entry) => entry.raw.kind === 'pi.tool-result');
          expect(interrupted?.raw).toMatchObject({
            conversationId: Number(q.ref.conversationId),
            presentationTask: {
              kind: 'pi.tool',
              input: {
                assistant: Number(occurrence.sourceMessageId.slice(3)),
                callId: occurrence.callId,
              },
              state: { status: 'terminal', outcome: { status: 'failed' } },
            },
            model: [
              {
                role: 'toolResult',
                toolName: 'ask_author',
                toolCallId: occurrence.callId,
                isError: true,
              },
            ],
          });
          const followOn = current.entries.find(
            (entry) =>
              entry.raw.kind === 'pi.assistant' &&
              Number(entry.entryId) > Number(interrupted!.entryId),
          );
          expect(followOn).toBeDefined();
          expect(followOn!.raw.presentationTask).toMatchObject({
            conversationId: Number(q.ref.conversationId),
            kind: 'pi.generation',
            state: {
              status: 'terminal',
              outcome: { status: 'completed', result: { entryId: Number(followOn!.entryId) } },
            },
          });
          console.info(
            'ordinal-native-terminal',
            JSON.stringify({
              scenario,
              conversationId: current.conversationId,
              interrupted,
              followOn,
            }),
          );
          return current;
        },
        { timeout: 5000 },
      );
      awaiting = 'cold presentation and event/store/snapshot projection';
      const committed = history.entries.find((entry) => entry.entryId === q.ref.entryId)!.raw
        .data as {
        occurrence: { sourceMessageId: string };
        choices: NativeReadContextQuestion['choices'];
        ordinalDomains: NativeReadContextQuestion['ordinalDomains'];
      };
      expect(committed.choices).toEqual(q.choices);
      expect(committed.ordinalDomains).toEqual(q.ordinalDomains);
      const anchor = committed.occurrence.sourceMessageId.slice(3);
      const source = {
        id: operation.sessionId,
        projectPath: root,
        status: 'idle',
        agentName: 'writer',
        messages: [
          {
            id: `pi@${anchor}`,
            nativeEntryId: anchor,
            role: 'assistant' as const,
            content: '',
            createdAt: 1,
          },
        ],
      };
      const snapshot = await enrichNativeSessionPresentation(source, (input) =>
        cold.readSessionPresentationHistory(input),
      );
      expect(snapshot.pendingQuestions).toHaveLength(1);
      const recovered = snapshot.pendingQuestions![0];
      expect(recovered.readContextQuestion).toEqual(sourceId);
      expect(recovered.ordinalDomains).toEqual(registered.metadata);
      expect(recovered.readContextChoices).toEqual(q.choices);
      expect(recovered.candidates).toEqual(q.candidates);
      expect(recovered.readContextChoices![1].selection.ordinalPoint).toBe('9007199254740993');
      expect(recovered.nativeRecovery?.reference.toolCallId).toBe('ordinal-cold-ask');
      expect(executions).toBe(1);
      expect(recovered).not.toHaveProperty('grant');

      if (typeof (globalThis as any).window === 'undefined') vi.stubGlobal('window', globalThis);
      if (typeof (globalThis as any).localStorage === 'undefined') {
        const storeMap = new Map<string, string>();
        vi.stubGlobal('localStorage', {
          getItem: (k: string) => storeMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storeMap.set(k, String(v));
          },
          removeItem: (k: string) => {
            storeMap.delete(k);
          },
          clear: () => {
            storeMap.clear();
          },
        });
      }
      const bridge = Object.assign((window as any).closureDesktop ?? {}, {
        agent: {
          ...((window as any).closureDesktop?.agent ?? {}),
          getAgentSession: async () =>
            enrichNativeSessionPresentation(source, (input) =>
              cold.readSessionPresentationHistory(input),
            ),
          listAgentBgTasks: async () => ({ tasks: [] }),
        },
      });
      Object.defineProperty(window, 'closureDesktop', { configurable: true, value: bridge });
      const { create } = await import('../../ui/node_modules/zustand/index.js');
      const { createAgentDiffSlice } = await import('../../ui/src/shared/store/agentDiffSlice');
      const { createAgentSessionSlice } = await import(
        '../../ui/src/shared/store/agentSessionSlice'
      );
      const { handleAgentStreamEvent } = await import('../../ui/src/shared/store/agentEvents');
      const { createWorkflowRuntime } = await import('../../../agent/src/runtime/workflow');
      const sessions = await import('../../../agent/src/agent/session');
      const persistence = await import('../../../agent/src/agent/persistence');
      const store = create<any>()((...args: any[]) => ({
        ...createAgentSessionSlice(...(args as Parameters<typeof createAgentSessionSlice>)),
        ...createAgentDiffSlice(...(args as Parameters<typeof createAgentDiffSlice>)),
        currentProject: { path: root },
        agentSessionId: operation.sessionId,
        activeChapterId: null,
        fieldMetadata: {},
        agentMessages: [],
        setPendingPatch: vi.fn(),
        setPausedReview: vi.fn(),
        restoreNativeAuthorProposals: async () => true,
      }));
      const mirror = sessions.createSession({
        id: operation.sessionId,
        agentName: 'writer',
        projectPath: root,
      });
      mirror.messages = source.messages;
      mirror.pendingQuestions = snapshot.pendingQuestions;
      persistence.persistSession(mirror);
      sessions.evictSession(operation.sessionId);
      const runtime = createWorkflowRuntime({
        nativeDialogue: cold.ports,
        onRuntimeEvent: (sid, event) =>
          handleAgentStreamEvent(store, { ...event, sessionId: sid, projectPath: root } as any),
      });
      runtime.getSession(operation.sessionId, root);
      expect(store.getState().pendingQuestionsBySession[operation.sessionId][0]).toMatchObject({
        ordinalDomains: q.ordinalDomains,
        readContextChoices: q.choices,
        readContextQuestion: q.ref,
      });
      store.getState().clearSessionPending(operation.sessionId);
      await store.getState().switchAgentSession(operation.sessionId);
      expect(store.getState().agentError).toBeNull();
      expect(store.getState().pendingQuestionsBySession[operation.sessionId][0]).toMatchObject({
        ordinalDomains: q.ordinalDomains,
        readContextChoices: q.choices,
        readContextQuestion: q.ref,
      });
      persistence.closeDb(root);
      sessions.evictSession(operation.sessionId);

      const answer = { kind: 'candidate' as const, index: 1, text: q.candidates[1].headline };
      const reference = {
        ...recovered.nativeRecovery!.reference,
        readContext: {
          question:
            scenario === 'wrong-question-ref' ? { ...q.ref, sha256: '0'.repeat(64) } : q.ref,
          answer,
        },
      };
      if (scenario === 'changed-registration')
        writeFileSync(
          path.join(root, 'project.yaml'),
          readFileSync(path.join(root, 'project.yaml'), 'utf8').replace('domain-1', 'domain-2'),
        );
      if (scenario === 'cancelled')
        resumedAbort.abort(new Error('author cancelled recovered submission'));
      const beforeDispatch = dispatches;
      stage = 'resume';
      const requestId = recoveredAuthorQuestionRequestId(reference);
      awaiting = 'runNativeTurn recovered submission (internal await not exposed)';
      resumedRun = cold.ports.runNativeTurn(
        {
          projectPath: root,
          sessionId: operation.sessionId,
          requestId,
          userContent: answer.text,
          permissionMode: 'discussion',
          modelRef: model,
          tools: specs,
          operationCapture: capture(),
          runPlan: { planId: 'owned' },
          maxRounds: 3,
          abort: resumedAbort.signal,
          recoveredAuthorQuestion: reference,
          onEvent: (event) => nativeEvents.push({ sessionId: 'recovered', event }),
        },
        async (call) => {
          expect(call.toolName).toBe('query_story');
          awaiting = 'readNativeReadContext actual query_story occurrence';
          resumedRead = await cold.ports.readNativeReadContext!({
            projectPath: root,
            sessionId: operation.sessionId,
            originalRequestId: requestId,
            source: 'ordinary',
            episodeId: 'ep-b',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: call.sourceMessageId,
              callId: call.callId,
              callIndex: call.callIndex,
              toolName: call.toolName,
            },
          });
          awaiting = 'runNativeTurn completion after native read';
          return { output: JSON.stringify(resumedRead) };
        },
      );
      let outcome: PiNativeTurnResult | undefined;
      let failure: unknown;
      void resumedRun.then(
        (value) => {
          outcome = value;
        },
        (error) => {
          failure = error;
        },
      );
      // Observe one submitted operation; this predicate never resubmits it.
      await vi.waitFor(
        async () => {
          lastHistory = await cold.readSessionPresentationHistory({
            projectPath: root,
            sessionId: operation.sessionId,
            limit: 100,
          });
          expect(failure).toBeUndefined();
          expect(outcome).toBeDefined();
        },
        { timeout: 5000 },
      );
      const result = await resumedRun;
      awaiting = 'contract assertions';
      console.info(
        'ordinal-native-routing',
        JSON.stringify({
          scenario,
          routes,
          result,
          resumedRead,
          pending: channel.listPending(operation.sessionId),
        }),
      );
      if (scenario === 'accepted') {
        expect(result.status, JSON.stringify(result)).toBe('completed');
        expect(resumedRead).toMatchObject({
          status: 'qualified',
          context: {
            originalRequestId: requestId,
            t: {
              kind: 'actual-ordinal-bound',
              ordinalDomainRef: registered.registrations[0],
              point: '9007199254740993',
            },
          },
        });
        registered.assertSourcesCurrent();
      } else if (scenario === 'changed-registration') {
        // Passive presentation may retain a stale snapshot. The actual native
        // qualification must refuse it, at admission or at the read boundary.
        if (resumedRead === undefined) {
          expect(result.status, JSON.stringify(result)).toBe('error');
          expect(JSON.stringify(result)).toContain('source-changed');
          expect(dispatches).toBe(beforeDispatch);
        } else
          expect(resumedRead).toMatchObject({ status: 'unavailable', reason: 'source-changed' });
      } else {
        expect(result.status, JSON.stringify(result)).not.toBe('completed');
        expect(dispatches).toBe(beforeDispatch);
        expect(resumedRead).toBeUndefined();
      }
    } catch (error) {
      console.error(
        'ordinal-native-fixture-boundary',
        JSON.stringify({
          scenario,
          awaiting,
          nativeEvents,
          routes,
          pending: channel.listPending(operation.sessionId),
          lastHistory,
        }),
      );
      throw error;
    } finally {
      resumedAbort.abort(new Error('cold ordinal fixture finished'));
      channel.abortSession(operation.sessionId);
      if (originalRun) await originalRun;
      if (host) await host.close();
      if (resumedRun) await Promise.allSettled([resumedRun]);
      const persistence = await import('../../../agent/src/agent/persistence');
      persistence.closeDb(root);
      closeDb();
      revokePath(root);
      rmBestEffort(root);
    }
  },
  30000,
);
