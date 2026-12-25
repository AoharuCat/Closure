import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import type {
  ModelRef,
  PiNativeToolSpec,
  PiNativeLiveToolOccurrence,
  PiNativeToolCall,
  NativeReadContextQuestion,
  NativeReadContextResolution,
} from '@closure/shared-contracts';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
const noProv = vi.hoisted(() => () => {
  throw new Error('unexpected provider');
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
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
    handleGenerateText: noProv,
    handleGenerateTextStream: noProv,
  })),
);
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  episodeOutlinesSchema,
  recoveredAuthorQuestionRequestId,
  type PiNativeRecoveredAuthorQuestion,
} from '@closure/shared-contracts';
import Database from 'better-sqlite3';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { reindexChapter } from '../../main/db/chapterChunkIndexer';
import { queryStoryHandler } from '../../main/ipc/toolHandlers/closureHandlers';
import { revokePath } from '@closure/shell-core/core/pathGuard';
import { rmBestEffort } from '../rmBestEffort';
import { readPackageBOrdinalDomainRegistrations } from '../../main/narrativeTime/packageBOrdinalDomains';
import { askAuthorTool } from '../../../../agent/src/tool/ask-author';
import { createQuestionChannel } from '../../../../agent/src/runtime/questionChannel';
import {
  narrowReadContext,
  storyTimeCeiling,
  type ReadContextChoice,
} from '@closure/shared-contracts';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import type { ToolHandlerContext } from '../../main/ipc/toolHandlers/types';
const hosts: ClosureDialogueHost[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  releases.splice(0).forEach((release) => release());
  while (hosts.length) await hosts.pop()!.close();
  closeDb();
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const model = { keyId: 'owned', modelId: 'bounded' };
const specs: PiNativeToolSpec[] = [
  { id: 'ask_author', description: 'Ask exact read scope', parametersJson: { type: 'object' } },
  {
    id: 'query_story',
    description: 'Consume native read scope',
    parametersJson: { type: 'object' },
  },
];
const occurrence = (call: PiNativeToolCall): PiNativeLiveToolOccurrence => ({
  kind: 'live-tool',
  sourceMessageId: call.sourceMessageId,
  callId: call.callId,
  callIndex: call.callIndex,
  toolName: call.toolName,
});
it.each([
  'accepted',
  'unanswered',
  'changed-order',
  'recovered',
  'recovered-order-drift',
  'child-inherit',
  'discussion-inherit',
  'discussion-live-input',
  'child-narrow',
  'child-widen',
  'answer-result-mismatch',
  'answer-kind-mismatch',
  'recovered-new-answer',
  'recovered-new-widen',
  'recovered-new-unanswered',
] as const)(
  'readonly native question flow: %s',
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), 'read-context-native-'));
    allowPath(root);
    const doc = createEmptyProjectDocument('Read witness');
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
    saveProject(root, doc);
    mkdirSync(path.join(root, 'chapters'));
    writeFileSync(path.join(root, 'chapters/first.md'), 'Before.');
    const isCouncil = scenario.startsWith('discussion-');
    const isChild = scenario.startsWith('child-') || isCouncil;
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    if (isChild) {
      await reindexChapter(getProject(path.resolve(root))!.projectId, root, 'first', {
        resolveModel: () => null,
      });
    }
    const councilSpecs: PiNativeToolSpec[] = [
      {
        id: 'workbench_plan_discussion',
        description: 'Plan independent read',
        parametersJson: { type: 'object' },
      },
      {
        id: 'dispatch_council_member',
        description: 'Dispatch frozen member',
        parametersJson: { type: 'object' },
      },
    ];
    const runSpecs = isCouncil
      ? [...specs, ...councilSpecs]
      : isChild
        ? [
            ...specs,
            {
              id: 'execute_prompt',
              description: 'Run exact child',
              parametersJson: { type: 'object' },
            },
          ]
        : specs;
    let councilPlan: import('@closure/shared-contracts').WorkbenchDiscussionPlan | undefined;
    const councilRequest: import('@closure/shared-contracts').WorkbenchDiscussionRequest = {
      id: 'read-plan',
      topic: 'Before chapter',
      objective: 'Check earlier evidence',
      method: 'Independent',
      round: 1,
      maxRounds: 1,
      members: [
        { id: 'reader', perspective: 'Reader', instruction: 'Read actual earlier evidence.' },
      ],
      basis: {
        kind: 'interpreted-current-author-request',
        excerpt: 'Please check the earlier chapter.',
        explanation: 'Requested reading.',
      },
    };
    const params = {
      question: 'Which reader scope?',
      readContextChoices: [
        {
          episodeId: 'ep-b',
          selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader', storyTime: 7 },
        },
      ],
    };
    const shown = deferred(),
      wake = deferred(),
      initialCouncil = deferred(),
      releaseCouncil = deferred();
    releases.push(wake.resolve, releaseCouncil.resolve);
    let question: NativeReadContextQuestion | undefined;
    let resolution: NativeReadContextResolution | undefined;
    const errors: string[] = [];
    let calls = 0;
    let recovering = false,
      recoveryStep = 0;
    let insideChild = false,
      childStep = 0;
    let childResolution: NativeReadContextResolution | undefined;
    const childParams = {
      question: 'Narrow child view',
      readContextChoices: [
        {
          episodeId: 'ep-b',
          selection: {
            version: 1,
            hBoundary: 'target-chapter',
            pov: scenario === 'child-widen' ? 'author' : 'reader',
            storyTime: 4,
          },
        },
      ],
    };
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        if (insideChild) {
          childStep++;
          const ask = !isCouncil && scenario !== 'child-inherit' && childStep === 1;
          const tool = childStep < (isCouncil ? 3 : scenario === 'child-inherit' ? 2 : 3);
          return {
            model: 'bounded',
            text: 'Exact child',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            finishReason: tool ? 'tool_use' : 'stop',
            ...(tool
              ? {
                  toolCalls: [
                    {
                      id: ask ? 'child-q' : 'child-read',
                      name: ask ? 'ask_author' : 'query_story',
                      arguments: JSON.stringify(ask ? childParams : { query: 'before' }),
                    },
                  ],
                }
              : {}),
          };
        }
        calls++;
        if (isCouncil) {
          if (scenario === 'discussion-live-input' && calls === 1) {
            initialCouncil.resolve();
            await releaseCouncil.promise;
            return {
              model: 'bounded',
              text: 'Initial reading finished.',
              usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
              finishReason: 'stop',
            };
          }
          const step = calls - (scenario === 'discussion-live-input' ? 1 : 0);
          const name =
            step === 1
              ? 'ask_author'
              : step === 2
                ? 'workbench_plan_discussion'
                : 'dispatch_council_member';
          const args =
            step === 1
              ? params
              : step === 2
                ? councilRequest
                : { plan: councilPlan!.ref, memberId: 'reader' };
          return {
            model: 'bounded',
            text: 'Actual council read',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            finishReason: step < 4 ? 'tool_use' : 'stop',
            ...(step < 4
              ? { toolCalls: [{ id: 'council-' + step, name, arguments: JSON.stringify(args) }] }
              : {}),
          };
        }
        if (recovering) {
          recoveryStep++;
          const newer = scenario.startsWith('recovered-new-');
          const ask = newer && recoveryStep === 1;
          const tool = recoveryStep < (newer ? 3 : 2);
          const newerParams = {
            question: 'A newer reading decision',
            readContextChoices: [
              {
                episodeId: 'ep-b',
                selection: {
                  version: 1,
                  hBoundary: 'target-chapter',
                  pov: scenario === 'recovered-new-widen' ? 'author' : 'reader',
                  storyTime: scenario === 'recovered-new-widen' ? 8 : 4,
                },
              },
            ],
          };
          return {
            model: 'bounded',
            text: 'Recovered original',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            finishReason: tool ? 'tool_use' : 'stop',
            ...(tool
              ? {
                  toolCalls: [
                    {
                      id: ask ? 'newer-q' : 'fresh-read',
                      name: ask ? 'ask_author' : 'query_story',
                      arguments: JSON.stringify(ask ? newerParams : { query: 'before' }),
                    },
                  ],
                }
              : {}),
          };
        }
        return {
          model: 'bounded',
          text: 'Owned native flow',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          finishReason: calls < 3 ? 'tool_use' : 'stop',
          ...(calls < 3
            ? {
                toolCalls: [
                  {
                    id: calls === 1 ? 'q' : 'read',
                    name: calls === 1 ? 'ask_author' : isChild ? 'execute_prompt' : 'query_story',
                    arguments: JSON.stringify(calls === 1 ? params : { query: 'before' }),
                  },
                ],
              }
            : {}),
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'owned-read-context',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    gateway.setModelHardLimits('default', 'default', {
      version: 1,
      provenance: 'owned-read-context',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(host);
    const operation = { projectPath: root, sessionId: 'R', originalRequestId: 'author-original' };
    const capture = captureNativeAuthorOperation(
      {
        projectPath: root,
        permissionMode: 'discussion',
        tools: runSpecs,
        roleToolCandidates: { 'skill-instruction': specs },
      },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1000000 }),
    );
    const run = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'R',
        requestId: operation.originalRequestId,
        userContent: 'Please check the earlier chapter.',
        permissionMode: 'discussion',
        modelRef: model,
        tools: runSpecs,
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        try {
          if (call.toolName === 'ask_author') {
            question = await host.ports.publishNativeReadContextQuestion!({
              operation,
              toolOccurrence: occurrence(call),
              params: call.args,
              questionId: 'read-context:q',
              choices: params.readContextChoices as NativeReadContextQuestion['choices'],
            });
            expect(
              (
                await host.ports.readNativeReadContext!({
                  ...operation,
                  source: 'ordinary',
                  episodeId: 'ep-b',
                  toolOccurrence: occurrence(call),
                })
              ).status,
            ).toBe('unavailable');
            shown.resolve();
            await wake.promise;
            return {
              output: 'Author selected scope.',
              metadata: {
                authorAnswer:
                  scenario === 'unanswered'
                    ? { kind: 'aborted' }
                    : { kind: 'candidate', index: 0, text: question.candidates[0].headline },
              },
            };
          }
          if (call.toolName === 'workbench_plan_discussion') {
            councilPlan = await host.ports.createNativeDiscussionPlan!({
              operation,
              toolOccurrence: occurrence(call),
              params: councilRequest,
              resolvedModels: [model],
              tools: [specs[1]],
            });
            return { output: JSON.stringify(councilPlan) };
          }
          if (call.toolName === 'execute_prompt' || call.toolName === 'dispatch_council_member') {
            insideChild = true;
            const childOperation = {
              projectPath: root,
              sessionId: 'child',
              originalRequestId: 'child-original',
            };
            const discussionClaim = isCouncil
              ? await host.ports.claimNativeDiscussionMember!({
                  operation,
                  toolOccurrence: occurrence(call),
                  params: { plan: councilPlan!.ref, memberId: 'reader' },
                  childSessionId: 'child',
                  childRequestId: 'child-original',
                })
              : undefined;
            const childTools = isCouncil ? [specs[1]] : specs;
            const child = await host.ports.runNativeChild(
              {
                childSessionId: 'child',
                parentSessionId: 'R',
                projectPath: root,
                requestId: 'child-original',
                role: isCouncil ? 'council-member-agent' : 'skill-instruction',
                systemPrompt: 'Use only bound earlier evidence.',
                taskPrompt: 'Check earlier context.',
                tools: childTools,
                toolCandidates: childTools,
                resolveTools: () => childTools,
                permissionMode: 'discussion',
                maxRounds: 1,
                abort: new AbortController().signal,
                ...(discussionClaim
                  ? { discussionClaim }
                  : {
                      operation: {
                        ref: operation,
                        role: 'skill-instruction',
                        source: 'skill-instruction' as const,
                        invocationKey: 'owned-child',
                        attempt: 1,
                        localRoot: true,
                        toolOccurrence: occurrence(call),
                      },
                    }),
              },
              async (childCall) => {
                if (childCall.toolName === 'ask_author') {
                  const q = await host.ports.publishNativeReadContextQuestion!({
                    operation: childOperation,
                    toolOccurrence: occurrence(childCall),
                    params: childCall.args,
                    questionId: 'read-context:child',
                    choices: childParams.readContextChoices as NativeReadContextQuestion['choices'],
                  });
                  await host.ports.answerNativeReadContextQuestion!({
                    projectPath: root,
                    sessionId: 'child',
                    ref: q.ref,
                    answer: { kind: 'candidate', index: 0, text: q.candidates[0].headline },
                  });
                  return {
                    output: 'Exact child answer',
                    metadata: {
                      authorAnswer: { kind: 'candidate', index: 0, text: q.candidates[0].headline },
                    },
                  };
                }
                childResolution = await host.ports.readNativeReadContext!({
                  ...childOperation,
                  source: 'ordinary',
                  episodeId: 'ep-b',
                  toolOccurrence: occurrence(childCall),
                });
                if (childResolution.status === 'qualified') {
                  const context = childResolution.context;
                  // Inheritance keeps the parent's genuine question/input/binding. The
                  // real child port proves ancestry; changing session fields would forge it.
                  if (scenario === 'child-inherit' || isCouncil)
                    expect(context.sessionId).toBe(operation.sessionId);
                  const validate =
                    (originalRequestId = childOperation.originalRequestId) =>
                    async () => {
                      const current = await host.ports.readNativeReadContext!({
                        ...childOperation,
                        originalRequestId,
                        source: 'ordinary',
                        toolOccurrence: occurrence(childCall),
                        expectedContextSha256: context.contextSha256,
                      });
                      if (
                        current.status !== 'qualified' ||
                        current.context.contextSha256 !== context.contextSha256
                      )
                        throw new Error('actual-child-query-binding-unavailable');
                    };
                  const query: ToolHandlerContext = {
                    projectDir: root,
                    sessionId: childOperation.sessionId,
                    params: { query: 'Before' },
                    abort: new AbortController().signal,
                    nativeTurnReference: {
                      ...childOperation,
                      toolOccurrence: occurrence(childCall),
                    },
                    readContext: context,
                    validateReadContext: validate(),
                  };
                  const actual = await queryStoryHandler(query);
                  expect(actual.metadata?.ok, JSON.stringify(actual)).toBe(true);
                  expect(actual.output).toContain('Before.');
                  const foreign = await queryStoryHandler({
                    ...query,
                    validateReadContext: validate('foreign-original'),
                  });
                  expect(foreign.metadata).toMatchObject({ ok: false });
                  expect(foreign.output).not.toContain('Before.');
                }
                return { output: JSON.stringify(childResolution) };
              },
            );
            insideChild = false;
            expect(child.status, JSON.stringify(child)).toBe('completed');
          }
          resolution = await host.ports.readNativeReadContext!({
            ...operation,
            source: 'ordinary',
            episodeId: 'ep-b',
            toolOccurrence: occurrence(call),
          });
          return { output: JSON.stringify(resolution) };
        } catch (error) {
          errors.push(String(error));
          shown.resolve();
          return { output: String(error), isError: true };
        }
      },
    );
    if (scenario === 'discussion-live-input') {
      await initialCouncil.promise;
      const target = await host.ports.readNativeWorkbenchTarget!({
        projectPath: root,
        sessionId: 'R',
      });
      expect(target).toBeDefined();
      await host.ports.sendNativeWorkbenchMessage!({
        id: 'reading-supplement',
        target: target!,
        text: 'Please check the earlier chapter.',
      });
      releaseCouncil.resolve();
    }
    await Promise.race([
      shown.promise,
      run.then(() => {
        throw new Error(`question missing: ${errors.join(';')}`);
      }),
    ]);
    expect(question, errors.join(';')).toBeDefined();
    if (
      scenario === 'accepted' ||
      scenario === 'changed-order' ||
      scenario === 'answer-result-mismatch' ||
      scenario === 'answer-kind-mismatch' ||
      isChild
    ) {
      await expect(
        host.ports.answerNativeReadContextQuestion!({
          projectPath: root,
          sessionId: 'R',
          ref: question!.ref,
          answer: { kind: 'candidate', index: 0, text: 'edited' },
        }),
      ).rejects.toThrow('exact-candidate');
      await host.ports.answerNativeReadContextQuestion!({
        projectPath: root,
        sessionId: 'R',
        ref: question!.ref,
        answer: { kind: 'candidate', index: 0, text: question!.candidates[0].headline },
      });
    }
    wake.resolve();
    const result = await run;
    expect(result.status, JSON.stringify({ result, errors })).toBe('completed');
    expect(errors, errors.join(';')).toEqual([]);
    expect(resolution?.status, JSON.stringify(resolution)).toBe(
      scenario === 'accepted' ||
        scenario === 'changed-order' ||
        scenario === 'answer-result-mismatch' ||
        scenario === 'answer-kind-mismatch' ||
        isChild
        ? 'qualified'
        : 'unavailable',
    );
    expect(
      (await host.ports.readNativeWorkbench!({ projectPath: root, sessionId: 'R' }))?.state,
    ).toBe('discussion');
    if (
      scenario === 'recovered' ||
      scenario === 'recovered-order-drift' ||
      scenario.startsWith('recovered-new-')
    ) {
      // Apply the native startup interruption outcome to retained, actually committed question/task rows.
      const db = new Database(
        path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      );
      let reference: PiNativeRecoveredAuthorQuestion;
      try {
        const tool = JSON.parse(
          (
            db
              .prepare(
                "SELECT record FROM tasks WHERE json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.input.callId')='q'",
              )
              .get() as { record: string }
          ).record,
        );
        const result = JSON.parse(
          (
            db
              .prepare('SELECT record FROM entries WHERE id=?')
              .get(tool.state.outcome.result.entryId) as { record: string }
          ).record,
        );
        tool.state.outcome = {
          status: 'failed',
          error: { message: 'Tool ask_author was interrupted and may have partially run' },
          result: { entryId: result.id },
        };
        result.model[0].isError = true;
        delete result.model[0].details;
        delete result.model[0].control;
        db.transaction(() => {
          db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(tool), tool.id);
          db.prepare('UPDATE entries SET record=? WHERE id=?').run(
            JSON.stringify(result),
            result.id,
          );
        })();
        reference = {
          sourceAssistantEntryId: String(tool.input.assistant),
          toolCallId: tool.input.callId,
          originalToolTaskId: String(tool.id),
          resultEntryId: String(result.id),
          readContext: {
            question: question!.ref,
            answer: { kind: 'candidate', index: 0, text: question!.candidates[0].headline },
          },
        };
      } finally {
        db.close();
      }
      if (scenario === 'recovered-order-drift') {
        const file = path.join(root, 'project.yaml');
        writeFileSync(file, readFileSync(file, 'utf8').replace('index: 0', 'index: 4'));
      }
      recovering = true;
      const requestId = recoveredAuthorQuestionRequestId(reference!);
      const freshCapture = captureNativeAuthorOperation(
        {
          projectPath: root,
          permissionMode: 'discussion',
          tools: runSpecs,
          roleToolCandidates: { 'skill-instruction': specs },
        },
        { planId: 'owned' },
        () => ({ ceilingTokens: 1000000 }),
      );
      const input = {
        projectPath: root,
        sessionId: 'R',
        requestId,
        userContent: question!.candidates[0].headline,
        permissionMode: 'discussion',
        modelRef: model,
        tools: specs,
        operationCapture: freshCapture,
        runPlan: { planId: 'owned' },
        maxRounds: 3,
        abort: new AbortController().signal,
        onEvent: () => undefined,
        recoveredAuthorQuestion: reference!,
      };
      let fresh: NativeReadContextResolution | undefined;
      let newerQuestion: NativeReadContextQuestion | undefined;
      const resumed = await host.ports.runNativeTurn(input, async (call) => {
        if (call.toolName === 'ask_author') {
          const choices = (
            call.args as { readContextChoices: NativeReadContextQuestion['choices'] }
          ).readContextChoices;
          newerQuestion = await host.ports.publishNativeReadContextQuestion!({
            operation: { ...operation, originalRequestId: requestId },
            toolOccurrence: occurrence(call),
            params: call.args,
            questionId: 'read-context:newer',
            choices,
          });
          if (scenario === 'recovered-new-unanswered')
            return {
              output: 'Author did not choose a replacement.',
              metadata: { authorAnswer: { kind: 'aborted' } },
            };
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: newerQuestion.candidates[0].headline,
          };
          await host.ports.answerNativeReadContextQuestion!({
            projectPath: root,
            sessionId: 'R',
            ref: newerQuestion.ref,
            answer,
          });
          return { output: 'Exact newer author answer.', metadata: { authorAnswer: answer } };
        }
        fresh = await host.ports.readNativeReadContext!({
          projectPath: root,
          sessionId: 'R',
          originalRequestId: requestId,
          source: 'ordinary',
          episodeId: 'ep-b',
          toolOccurrence: occurrence(call),
        });
        return { output: JSON.stringify(fresh) };
      });
      if (scenario === 'recovered-order-drift') {
        expect(resumed).toMatchObject({ status: 'error' });
        expect(recoveryStep).toBe(0);
      } else {
        expect(resumed.status, JSON.stringify(resumed)).toBe('completed');
        if (scenario === 'recovered-new-widen')
          expect(fresh).toMatchObject({ status: 'unavailable', reason: 'scope-widened' });
        else {
          expect(fresh, JSON.stringify(fresh)).toMatchObject({
            status: 'qualified',
            context: {
              originalRequestId: requestId,
              provenance: {
                source: 'native-question',
                questionEntryId:
                  scenario === 'recovered-new-answer'
                    ? newerQuestion!.ref.entryId
                    : question!.ref.entryId,
              },
              t: { kind: 'ordinal-bound', ceiling: scenario === 'recovered-new-answer' ? 4 : 7 },
            },
          });
          if (scenario === 'recovered-new-answer') {
            expect(fresh?.status === 'qualified' && fresh.context.binding?.question).toEqual(
              newerQuestion!.ref,
            );
            expect(
              fresh?.status === 'qualified' && fresh.context.binding?.question.entryId,
            ).not.toBe(question!.ref.entryId);
          }
        }
        const count = calls;
        await host.ports.runNativeTurn(input, async () => {
          throw new Error('old tool must not run');
        });
        expect(calls).toBe(count);
      }
    }
    if (isChild) {
      expect(childResolution, JSON.stringify(childResolution)).toMatchObject({
        status: scenario === 'child-widen' ? 'unavailable' : 'qualified',
      });
      if (childResolution?.status === 'qualified')
        expect(childResolution.context.t).toEqual({
          kind: 'ordinal-bound',
          ceiling: scenario === 'child-narrow' ? 4 : 7,
        });
    }
    if (scenario === 'answer-kind-mismatch') {
      const db = new Database(
        path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      );
      try {
        const answer = JSON.parse(
          (
            db
              .prepare(
                "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.read-context-answer'",
              )
              .get() as { record: string }
          ).record,
        );
        const result = JSON.parse(
          (
            db
              .prepare(
                "SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolCallId')='q'",
              )
              .get() as { record: string }
          ).record,
        );
        answer.data.answer.kind = 'custom';
        result.model[0].details.authorAnswer.kind = 'custom';
        db.transaction(() => {
          for (const entry of [answer, result])
            db.prepare('UPDATE entries SET record=? WHERE id=?').run(
              JSON.stringify(entry),
              entry.id,
            );
        })();
      } finally {
        db.close();
      }
      expect(
        await host.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
          episodeId: 'ep-b',
        }),
      ).toMatchObject({ status: 'unavailable' });
    }
    if (scenario === 'answer-result-mismatch') {
      const db = new Database(
        path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      );
      try {
        const entry = JSON.parse(
          (
            db
              .prepare(
                "SELECT record FROM entries WHERE json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolCallId')='q'",
              )
              .get() as { record: string }
          ).record,
        );
        entry.model[0].details.authorAnswer.text = 'A different answer';
        db.prepare('UPDATE entries SET record=? WHERE id=?').run(JSON.stringify(entry), entry.id);
      } finally {
        db.close();
      }
      expect(
        await host.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
          episodeId: 'ep-b',
        }),
      ).toMatchObject({ status: 'unavailable' });
    }
    if (resolution?.status === 'qualified') {
      expect(resolution.context).toMatchObject({
        pov: { kind: 'reader' },
        t: { kind: 'ordinal-bound', ceiling: 7 },
        h: { targetOrdinal: 1, includeTargetPreEdit: false },
        binding: { question: question!.ref },
      });
      if (scenario === 'changed-order') {
        const file = path.join(root, 'project.yaml');
        const source = readFileSync(file, 'utf8');
        writeFileSync(file, source.replace('index: 0', 'index: 4'));
        expect(
          await host.ports.readNativeReadContext!({
            ...operation,
            source: 'ordinary',
            episodeId: 'ep-b',
            expectedContextSha256: resolution.context.contextSha256,
          }),
        ).toMatchObject({ status: 'unavailable' });
      }
    }
  },
  30000,
);
const ordinalScenarios = [
  'accepted',
  'unanswered',
  'foreign-registry',
  'wrong-domain',
  'wrong-revision',
  'wrong-work',
  'wrong-clock',
  'source-before-answer',
  'source-after-await',
  'cancel-after-await',
  'legacy',
  'unbound',
  'permission-after-await',
] as const;
it.each(ordinalScenarios)(
  'registered ordinal native author choice: %s',
  async (scenario) => {
    const root = mkdtempSync(path.join(tmpdir(), 'read-ordinal-native-'));
    allowPath(root);
    const copiedRoots: string[] = [];
    const controller = new AbortController();
    const readReady = deferred(),
      releaseRead = deferred(),
      shown = deferred();
    let host: ClosureDialogueHost | undefined;
    let run: Promise<unknown> | undefined;
    const channel = createQuestionChannel({
      emit: (_session, event) => {
        if (event.type === 'question_pending') shown.resolve();
      },
    });
    const errors: string[] = [];
    let question: NativeReadContextQuestion | undefined;
    let askOutput = '';
    let observed: NativeReadContextResolution | undefined,
      final: NativeReadContextResolution | undefined;
    try {
      const doc = createEmptyProjectDocument('Native ordinal registration');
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
      let ref = structuredClone(registered.registrations[0]);
      if (scenario === 'foreign-registry') {
        const copy = mkdtempSync(path.join(tmpdir(), 'read-ordinal-copied-'));
        copiedRoots.push(copy);
        allowPath(copy);
        writeFileSync(
          path.join(copy, 'project.yaml'),
          readFileSync(path.join(root, 'project.yaml')),
        );
        ensureProject({
          name: doc.meta.name,
          type: 'novel',
          localFingerprint: path.resolve(copy),
          path: path.resolve(copy),
        });
        ref = readPackageBOrdinalDomainRegistrations(copy).registrations[0];
        expect(ref.registrationSource.contentHash).toBe(
          registered.registrations[0].registrationSource.contentHash,
        );
        expect(ref.registrationSource.work).not.toEqual(
          registered.registrations[0].registrationSource.work,
        );
      }
      if (scenario === 'wrong-domain') ref.domainId = 'not-registered';
      if (scenario === 'wrong-revision') ref.revision = 'not-current';
      if (scenario === 'wrong-work') ref.workId = 'other-work';
      if (scenario === 'wrong-clock') ref.registrationSource.clock = 'creative-field-version';
      const actual: ReadContextChoice = {
        episodeId: 'ep-b',
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'reader',
          ordinalDomainRef: ref,
          ordinalPoint: '9007199254740993',
        },
      };
      const legacy: ReadContextChoice = {
        episodeId: 'ep-b',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader', storyTime: 7 },
      };
      const unbound: ReadContextChoice = {
        episodeId: 'ep-b',
        selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
      };
      const choices =
        scenario === 'legacy' ? [legacy] : scenario === 'unbound' ? [unbound] : [legacy, actual];
      const params = {
        question: 'Choose the native registered reading point',
        readContextChoices: choices,
      };
      let rounds = 0;
      const gateway = createGatewayModels({
        gatewayDispatch: async () => {
          rounds++;
          return {
            model: 'bounded',
            text: 'Synthetic ordinal producer',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            finishReason: rounds < 3 ? 'tool_use' : 'stop',
            ...(rounds < 3
              ? {
                  toolCalls: [
                    {
                      id: rounds === 1 ? 'ordinal-ask' : 'ordinal-read',
                      name: rounds === 1 ? 'ask_author' : 'query_story',
                      arguments: JSON.stringify(rounds === 1 ? params : { query: 'before' }),
                    },
                  ],
                }
              : {}),
          };
        },
      });
      gateway.setModelHardLimits('owned', 'bounded', {
        version: 1,
        provenance: 'owned-ordinal',
        contextWindow: 32768,
        maxOutputTokens: 4096,
      });
      gateway.setModelHardLimits('default', 'default', {
        version: 1,
        provenance: 'owned-ordinal',
        contextWindow: 32768,
        maxOutputTokens: 4096,
      });
      host = await openClosureDialogueHost({
        projectPath: root,
        gateway,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
      });
      const owner = host;
      const operation = {
        projectPath: root,
        sessionId: 'ordinal',
        originalRequestId: 'actual-author',
      };
      const capture = captureNativeAuthorOperation(
        { projectPath: root, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
        { planId: 'owned' },
        () => ({ ceilingTokens: 1000000 }),
      );
      run = owner.ports.runNativeTurn(
        {
          projectPath: root,
          sessionId: operation.sessionId,
          requestId: operation.originalRequestId,
          userContent: 'Use the actual author choice.',
          permissionMode: 'discussion',
          modelRef: model,
          tools: specs,
          operationCapture: capture,
          runPlan: { planId: 'owned' },
          maxRounds: 4,
          abort: controller.signal,
          onEvent: () => undefined,
        },
        async (call) => {
          try {
            if (call.toolName === 'ask_author') {
              const result = await askAuthorTool.execute(params, {
                sessionId: operation.sessionId,
                projectPath: root,
                abort: controller.signal,
                nativeTurnReference: {
                  sessionId: operation.sessionId,
                  originalRequestId: operation.originalRequestId,
                  toolOccurrence: occurrence(call),
                },
                questionChannel: channel,
                skillExecutor: {
                  executeSkillByName: async () => {
                    throw new Error('unexpected skill');
                  },
                  runSubagent: async () => {
                    throw new Error('unexpected subagent');
                  },
                  runAgentWithExplicitSystem: async () => {
                    throw new Error('unexpected child');
                  },
                  runChapterChain: async () => {
                    throw new Error('unexpected chain');
                  },
                  publishReadContextQuestion: async (
                    sessionId,
                    operands,
                    proposals,
                    questionId,
                    original,
                  ) => {
                    if (!original.toolOccurrence) throw new Error('actual occurrence missing');
                    question = await owner.ports.publishNativeReadContextQuestion!({
                      operation: { ...operation, sessionId },
                      toolOccurrence: original.toolOccurrence,
                      params: operands,
                      questionId,
                      choices: proposals,
                    });
                    return question;
                  },
                },
              });
              askOutput = result.output;
              return result;
            }
            const input = {
              ...operation,
              source: 'ordinary' as const,
              episodeId: 'ep-b',
              toolOccurrence: occurrence(call),
            };
            if (scenario === 'permission-after-await')
              expect(
                await owner.ports.readNativeReadContext!({
                  ...input,
                  originalRequestId: 'another-original',
                }),
              ).toMatchObject({ status: 'unavailable' });
            observed = await owner.ports.readNativeReadContext!(input);
            shown.resolve();
            readReady.resolve();
            await releaseRead.promise;
            final = await owner.ports.readNativeReadContext!({
              ...input,
              ...(observed.status === 'qualified'
                ? { expectedContextSha256: observed.context.contextSha256 }
                : {}),
            });
            return { output: JSON.stringify(final) };
          } catch (error) {
            errors.push(String(error));
            shown.resolve();
            if (call.toolName === 'query_story') readReady.resolve();
            return { output: String(error), isError: true };
          }
        },
      );
      await Promise.race([
        shown.promise,
        run.then(() => {
          throw new Error('Native question was not shown: ' + errors.join(';'));
        }),
      ]);
      const refused = [
        'foreign-registry',
        'wrong-domain',
        'wrong-revision',
        'wrong-work',
        'wrong-clock',
      ].includes(scenario);
      if (refused) {
        expect(question).toBeUndefined();
        expect(channel.hasPending(operation.sessionId)).toBe(false);
        if (scenario === 'wrong-work' || scenario === 'wrong-clock')
          expect(askOutput).toContain('未创建提问卡');
        else expect(errors.join(';')).toContain('invalid-selection');
      } else {
        expect(question, errors.join(';')).toBeDefined();
        const q = question!;
        const chosen = choices.length - 1;
        expect(channel.listPending(operation.sessionId)[0].readContextQuestion).toEqual(q.ref);
        expect(channel.listPending(operation.sessionId)[0].readContextChoices).toEqual(q.choices);
        if (scenario !== 'legacy' && scenario !== 'unbound') {
          expect(q.choices[chosen].selection).toEqual(actual.selection);
          expect(q.ordinalDomains).toEqual(registered.metadata);
          expect(channel.listPending(operation.sessionId)[0].ordinalDomains).toEqual(
            q.ordinalDomains,
          );
          expect(q.candidates[chosen].detail).toContain(
            '认知时间：actual-order 9007199254740993 步（登记修订 domain-1）',
          );
          expect(q.candidates[0].detail).toContain('旧版来源记录顺序上限 7');
        } else expect(q.ordinalDomains).toBeUndefined();
        if (scenario === 'unanswered')
          channel.resolve(operation.sessionId, q.ref.questionId, { kind: 'aborted' });
        else {
          const answer = {
            kind: 'candidate' as const,
            index: chosen,
            text: q.candidates[chosen].headline,
          };
          await expect(
            owner.ports.answerNativeReadContextQuestion!({
              projectPath: root,
              sessionId: operation.sessionId,
              ref: { ...q.ref, sha256: '0'.repeat(64) },
              answer,
            }),
          ).rejects.toThrow('question-mismatch');
          if (scenario === 'source-before-answer') {
            writeFileSync(
              path.join(root, 'project.yaml'),
              readFileSync(path.join(root, 'project.yaml'), 'utf8').replace('domain-1', 'domain-2'),
            );
            await expect(
              owner.ports.answerNativeReadContextQuestion!({
                projectPath: root,
                sessionId: operation.sessionId,
                ref: q.ref,
                answer,
              }),
            ).rejects.toThrow('source-changed');
            channel.resolve(operation.sessionId, q.ref.questionId, { kind: 'aborted' });
          } else {
            await owner.ports.answerNativeReadContextQuestion!({
              projectPath: root,
              sessionId: operation.sessionId,
              ref: q.ref,
              answer,
            });
            channel.resolve(operation.sessionId, q.ref.questionId, answer);
          }
        }
      }
      await Promise.race([
        readReady.promise,
        run.then(() => {
          throw new Error('Native query missing: ' + errors.join(';'));
        }),
      ]);
      if (!refused && scenario !== 'unanswered' && scenario !== 'source-before-answer') {
        expect(observed).toMatchObject({ status: 'qualified' });
        if (observed?.status === 'qualified') {
          if (scenario === 'permission-after-await') {
            const { contextSha256, ...content } = observed.context;
            expect(contextSha256).toBe(nativeSourceHash(content));
            expect(
              nativeSourceHash({ ...content, t: { ...content.t, point: '9007199254740992' } }),
            ).not.toBe(contextSha256);
          }
          if (scenario === 'legacy') {
            expect(observed.context.t).toEqual({ kind: 'ordinal-bound', ceiling: 7 });
            expect(storyTimeCeiling(observed.context.t)).toBe(7);
          } else if (scenario === 'unbound')
            expect(observed.context.t).toEqual({
              kind: 'unknown',
              reason: 'author-story-time-unspecified',
            });
          else {
            expect(observed.context.t).toEqual({
              kind: 'actual-ordinal-bound',
              ordinalDomainRef: registered.registrations[0],
              point: '9007199254740993',
            });
            expect(storyTimeCeiling(observed.context.t)).toBeUndefined();
            const child = structuredClone(observed.context);
            if (child.t.kind !== 'actual-ordinal-bound') throw new Error('Actual context missing');
            child.t.point = '9007199254740992';
            expect(narrowReadContext(observed.context, child)).toEqual({ ok: true });
            child.t.ordinalDomainRef.registrationSource.work = {
              namespace: 'project',
              workId: doc.meta.id,
              registryId: '90000',
            };
            expect(narrowReadContext(observed.context, child)).toEqual({
              ok: false,
              reason: 't-widened',
            });
          }
        }
      } else expect(observed).toMatchObject({ status: 'unavailable' });
      if (scenario === 'source-after-await')
        writeFileSync(
          path.join(root, 'project.yaml'),
          readFileSync(path.join(root, 'project.yaml'), 'utf8').replace('domain-1', 'domain-2'),
        );
      if (scenario === 'cancel-after-await')
        controller.abort(new Error('actual originating owner stopped'));
      if (scenario === 'permission-after-await') {
        const db = new Database(
          path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
        );
        try {
          expect(
            db
              .prepare(
                "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation' AND scope_id=?",
              )
              .run(question!.ref.conversationId).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
      }
      releaseRead.resolve();
      await run;
      if (scenario === 'source-after-await')
        expect(final).toMatchObject({ status: 'unavailable', reason: 'source-changed' });
      else if (scenario === 'source-before-answer')
        expect(final).toMatchObject({ status: 'unavailable' });
      else if (
        scenario === 'cancel-after-await' ||
        scenario === 'permission-after-await' ||
        scenario === 'unanswered' ||
        refused
      )
        expect(final).toMatchObject({ status: 'unavailable' });
      else expect(final).toMatchObject({ status: 'qualified' });
      if (!refused) expect(errors).toEqual([]);
    } finally {
      channel.abortSession('ordinal');
      releaseRead.resolve();
      if (run) await run;
      if (host) await host.close();
      closeDb();
      revokePath(root);
      rmBestEffort(root);
      for (const copy of copiedRoots) {
        revokePath(copy);
        rmBestEffort(copy);
      }
    }
  },
  30000,
);
