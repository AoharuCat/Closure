import './nativeAxisCompletionFixture';
import { vi } from 'vitest';
import type { NativeDialoguePorts, ReadContextSelection } from '@closure/shared-contracts';
const route = vi.hoisted(() => ({
  ports: undefined as
    | import('../../main/runtime/piDurable/dialogueHost').ClosureDialogueHost['ports']
    | undefined,
  host: undefined as
    | Pick<
        import('../../main/runtime/piDurable/dialogueHost').ClosureDialogueHost,
        'captureOriginalRequestBookend'
      >
    | undefined,
  afterRead: undefined as (() => void) | undefined,
  afterSourceUpdateRead: undefined as (() => Promise<void> | void) | undefined,
  afterPromiseRead: undefined as
    | ((result: import('../../main/ipc/toolHandlers/types').ToolExecuteResponse) => void)
    | undefined,
  beforePromiseDelivery: undefined as (() => void) | undefined,
  afterReadEvent: undefined as
    | Parameters<NativeDialoguePorts['runNativeTurn']>[0]['onEvent']
    | undefined,
  abortRead: undefined as (() => void) | undefined,
  unavailable: new Set<string>(),
}));
// Platform/model configuration belongs to nativeAxisCompletionFixture. A
// second importOriginal factory here would initialize real configuration in a
// different module graph before that fixture's offline bindings are installed.
// Only route the concrete live host instance. Original receipt/completion readers
// remain the actual cold Registry readers; no qualification result is fabricated.
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', { spy: true });
import {
  captureNativeOriginalRequestBookendForProject,
  nativeDialoguePorts,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
const actualDialogueHostRegistry = await vi.importActual<
  typeof import('../../main/runtime/piDurable/dialogueHostRegistry')
>('../../main/runtime/piDurable/dialogueHostRegistry');
vi.mocked(captureNativeOriginalRequestBookendForProject).mockImplementation(
  async (...args: Parameters<typeof captureNativeOriginalRequestBookendForProject>) =>
    route.host
      ? route.host.captureOriginalRequestBookend(...args)
      : actualDialogueHostRegistry.captureNativeOriginalRequestBookendForProject(...args),
);
const realDialoguePortEntries = Object.entries(nativeDialoguePorts) as Array<[string, unknown]>;
for (const [key, targetVal] of realDialoguePortEntries) {
  Object.defineProperty(nativeDialoguePorts, key, {
    configurable: true,
    enumerable: true,
    get() {
      if (route.unavailable.has(key)) return undefined;
      if (key === 'readNativeSourceUpdatePublication' && route.ports) {
        return async (
          ...args: Parameters<typeof nativeDialoguePorts.readNativeSourceUpdatePublication>
        ) => {
          const answer = await route.ports!.readNativeSourceUpdatePublication(...args);
          await route.afterSourceUpdateRead?.();
          return answer;
        };
      }
      if (key === 'readNativeSourceUpdate') {
        return async (
          ...args: Parameters<NonNullable<NativeDialoguePorts['readNativeSourceUpdate']>>
        ) => {
          const answer = await (
            targetVal as NonNullable<NativeDialoguePorts['readNativeSourceUpdate']>
          )(...args);
          await route.afterSourceUpdateRead?.();
          return answer;
        };
      }
      if (key === 'readNativeReadContext' && route.ports) {
        return async (
          ...args: Parameters<NonNullable<NativeDialoguePorts['readNativeReadContext']>>
        ) => {
          const answer = await route.ports!.readNativeReadContext!(...args);
          route.afterRead?.();
          return answer;
        };
      }
      if (
        route.ports &&
        ![
          'readNativeSourceUpdate',
          'readNativeOperationUsage',
          'readNativeSourceUpdateAxisCompletions',
          'readNativeManualChapter',
          'readNativeManualChapterLanding',
        ].includes(key)
      ) {
        const method = Reflect.get(route.ports, key);
        if (method !== undefined) return method;
      }
      return targetVal;
    },
  });
}
// Observe the real installed handler's return and its retained delivery fence.
// Forward both unchanged: no fabricated result, source witness or native proof.
vi.mock('../../main/ipc/toolHandlers/promiseLedgerHandlers', async (original) => {
  const module =
    await original<typeof import('../../main/ipc/toolHandlers/promiseLedgerHandlers')>();
  const queryPromiseHandler: typeof module.queryPromiseHandler = async (context) => {
    const result = await module.queryPromiseHandler(context);
    if (route.beforePromiseDelivery) {
      const assertCurrent = context.assertSourceOccurrenceDelivery;
      if (!assertCurrent)
        throw new Error('TEST installed Promise read omitted its delivery witness');
      context.assertSourceOccurrenceDelivery = () => {
        route.beforePromiseDelivery?.();
        assertCurrent();
      };
    }
    route.afterPromiseRead?.(result);
    return result;
  };
  return { ...module, queryPromiseHandler };
});
import {
  captureNativeAuthorOperation,
  captureNativeOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeSourceUpdateAction } from '../../main/runtime/piDurable/sourceUpdateActions';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import {
  capturePackageBSourceEvidence,
  type PackageBSourceCaptureRequest,
} from '../../main/narrativeTime/packageBSourceCapture';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import {
  registry,
  registerBuiltinTools,
  projectToolSpecForNative,
  createWorkflowRuntime,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { flushSessionTranscript } from '../../../../agent/src/agent/session';
import { closeDb as closeAgentDb } from '../../../../agent/src/agent/persistence';
import { WRITER_READONLY_TOOL_IDS } from '../../../../agent/src/nodes/writer-node';
import { linkResearchArchiveDispatchResult } from '../../../../agent/src/nodes/research-archive-dependencies';
import { loadProject } from '../../main/sync';
import {
  readNativeChapterProjectDocument,
  readNativeChapterWorldSource,
  createNativeChapterSourceValidator,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { qualifyNativeAcceptedToolProducer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';

export const packageBReadFixture = route;
/** Reuse the real source-update intake for a second/multi-chapter action. */
export async function preparePackageBWorldUpdate(
  host: Awaited<ReturnType<typeof openClosureDialogueHost>>,
  projectPath: string,
  chapterIds: string[],
  actionId: string,
) {
  const input = { projectPath, chapterIds, actionId, stages: ['world' as const] };
  await captureNativeSourceUpdateAction(input, () =>
    captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'package-b-update-TEST' },
        roles: {
          'source-update-world': {
            slot: 'extraction',
            permissionMode: 'readonly',
            toolCandidates: [],
            maxRounds: 1,
            generation: { responseMode: 'json' },
          },
        },
      },
      () => ({ ceilingTokens: 1000000 }),
    ),
  );
  const prepared = await host.ports.prepareNativeSourceUpdate!(input);
  return { operation: prepared.operation, expectedPacketHash: prepared.packetHash };
}
/** Genuine native author original -> ask_author -> saved answer -> running tool.
 * Only the physical model transport is an offline scripted fixture. */
export async function withPackageBCaptureRead<T>(
  projectPath: string,
  episodeId: string,
  selection: ReadContextSelection,
  consume: (
    capture: typeof capturePackageBSourceEvidence,
    request: PackageBSourceCaptureRequest,
  ) => Promise<T>,
  queryParams?: Record<string, unknown>,
  readToolId: 'query_promise' | 'query_story' = 'query_promise',
  configuredWriter = false,
) {
  const identity = resolveProjectWorkIdentity(projectPath);
  if (!identity.ok) throw new Error('TEST missing work');
  let step = 0;
  let phase: 'parent' | 'local' | 'plan-review' | 'research' | 'verify' | 'draft' | 'declaration' =
      'parent',
    readIssued = false;
  const childReadToolId =
    configuredWriter && readToolId === 'query_story' ? 'recall_story' : readToolId;
  const childReadArgs =
    childReadToolId === 'recall_story'
      ? {
          mode: 'search',
          ...(typeof queryParams?.query === 'string' ? { query: queryParams.query } : {}),
          ...(typeof queryParams?.total_tokens === 'number'
            ? { totalTokens: queryParams.total_tokens }
            : {}),
          ...(typeof queryParams?.output_reserve === 'number'
            ? { outputReserve: queryParams.output_reserve }
            : {}),
          ...(queryParams ? { params: queryParams } : {}),
        }
      : queryParams;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      if (
        configuredWriter &&
        (phase === 'plan-review' || phase === 'parent' || phase === 'local')
      ) {
        if (phase === 'plan-review') {
          return {
            model: 'bounded',
            text: JSON.stringify({ verdict: 'pass', summary: 'Brief verified', findings: [] }),
            finishReason: 'stop' as const,
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          };
        }
        const systemText = call.payload.request.messages
          .filter((m) => m.role === 'system')
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join('\n');
        const promptText = [
          systemText,
          ...call.payload.request.messages.map((m) =>
            typeof m.content === 'string'
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .map((p) =>
                      p && typeof p === 'object' && 'text' in p && typeof p.text === 'string'
                        ? p.text
                        : '',
                    )
                    .join('\n')
                : '',
          ),
        ].join('\n');
        if (
          (promptText.includes('brief-reviewer') ||
            promptText.includes('规划审核') ||
            promptText.includes('"verdict"')) &&
          !promptText.includes('RESEARCH_BRIEF_READY') &&
          !promptText.includes('VERIFICATION_VERDICT_READY') &&
          !promptText.includes('DRAFT_READY') &&
          !promptText.includes('CAST_DECLARATION_READY')
        ) {
          return {
            model: 'bounded',
            text: JSON.stringify({ verdict: 'pass', summary: 'Brief verified', findings: [] }),
            finishReason: 'stop' as const,
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          };
        }
      }
      if (phase !== 'parent') {
        const read = phase === 'research' && !readIssued;
        if (read) readIssued = true;
        const text =
          phase === 'research'
            ? JSON.stringify({
                plan: 'Use the accepted disclosure',
                entries: [],
                issues: [],
                execution_plan: [],
                deviations: [],
              }) + '\n<RESEARCH_BRIEF_READY>'
            : phase === 'verify'
              ? JSON.stringify({
                  checklist: {
                    entities_checked: true,
                    sources_grounded: true,
                    gaps_cleared: true,
                    contradictions_zero: true,
                  },
                  pass: true,
                  gaps: [],
                  suggestions: [],
                  archive_issues: [],
                }) + '\n<VERIFICATION_VERDICT_READY>'
              : phase === 'draft'
                ? JSON.stringify({
                    title: 'After the disclosure',
                    text: 'Mira considered the disclosed claim.',
                    wordCount: 6,
                    chapterId: episodeId,
                  }) + '\n<DRAFT_READY>'
                : phase === 'declaration'
                  ? JSON.stringify({
                      synopsis: 'Mira considers the claim.',
                      present: [],
                      mentioned: [],
                    }) + '\n<CAST_DECLARATION_READY>'
                  : 'Actual director completed';
        return {
          model: 'bounded',
          text: read ? '' : text,
          finishReason: read ? ('tool_use' as const) : ('stop' as const),
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          ...(read
            ? {
                toolCalls: [
                  {
                    id: 'child-story',
                    name: childReadToolId,
                    arguments: JSON.stringify(childReadArgs),
                  },
                ],
              }
            : {}),
        };
      }
      const tool =
        ++step === 1
          ? {
              id: 'scope',
              name: 'ask_author',
              arguments: JSON.stringify({
                question: 'TEST scope',
                readContextChoices: [{ episodeId, selection }],
              }),
            }
          : step === 2
            ? {
                id: 'capture',
                name: configuredWriter ? 'write_chapter' : readToolId,
                arguments: JSON.stringify(
                  configuredWriter
                    ? { episodeId }
                    : (queryParams ?? { projection: 'actual-progress', episodeId }),
                ),
              }
            : undefined;
      return {
        model: 'bounded',
        text: 'TEST bounded response',
        finishReason: tool ? ('tool_use' as const) : ('stop' as const),
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        ...(tool ? { toolCalls: [tool] } : {}),
      };
    },
  });
  gateway.setModelHardLimits('owned', 'bounded', {
    version: 1,
    provenance: 'package-b-TEST',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => identity.identity,
    resolveWorkIdentity: () => identity.identity,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  route.ports = host.ports;
  route.host = host;
  registerBuiltinTools();
  const readSpec = projectToolSpecForNative(registry.get(readToolId)!);
  const writerReads = configuredWriter
    ? WRITER_READONLY_TOOL_IDS.map((id) => projectToolSpecForNative(registry.get(id)!))
    : [];
  const tools = [
    { id: 'ask_author', description: 'TEST scope', parametersJson: { type: 'object' } },
    configuredWriter ? projectToolSpecForNative(registry.get('write_chapter')!) : readSpec,
  ];
  const token = captureNativeAuthorOperation(
    {
      projectPath,
      permissionMode: 'discussion',
      tools,
      roleToolCandidates: configuredWriter
        ? { 'writer-selfcheck': writerReads, 'writer-draft': writerReads }
        : {},
    },
    { planId: 'package-b-TEST' },
    () => ({ ceilingTokens: 1000000 }),
  );
  if (!token) throw new Error('TEST native author original capture missing');
  captureNativeOrdinarySource(token, projectPath);
  const operation = {
    projectPath,
    sessionId: `package-b-${crypto.randomUUID()}`,
    originalRequestId: `read-${crypto.randomUUID()}`,
  };
  const abort = new AbortController();
  route.abortRead = () => abort.abort(new Error('TEST native author read aborted'));
  let questionEntryId: string | undefined;
  let consumed = false,
    value: T | undefined,
    failure: unknown;
  try {
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: operation.sessionId,
        requestId: operation.originalRequestId,
        userContent: 'TEST inspect captured sources.',
        permissionMode: 'discussion',
        modelRef: { keyId: 'owned', modelId: 'bounded' },
        tools,
        operationCapture: token,
        runPlan: { planId: 'package-b-TEST' },
        maxRounds: 4,
        toolErrorPolicy: 'three-consecutive-all-error-rounds',
        abort: abort.signal,
        onEvent: (event) => route.afterReadEvent?.(event),
      },
      async (call) => {
        const toolOccurrence = {
          kind: 'live-tool' as const,
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        };
        if (call.toolName === 'ask_author') {
          const q = await host.ports.publishNativeReadContextQuestion!({
            operation,
            toolOccurrence,
            params: call.args,
            questionId: 'package-b-scope',
            choices: (call.args as { readContextChoices: never }).readContextChoices,
          });
          questionEntryId = q.ref.entryId;
          const answer = { kind: 'candidate' as const, index: 0, text: q.candidates[0].headline };
          await host.ports.answerNativeReadContextQuestion!({
            projectPath,
            sessionId: operation.sessionId,
            ref: q.ref,
            answer,
          });
          return { output: 'TEST selected', metadata: { authorAnswer: answer } };
        }
        consumed = true;
        try {
          // Prove the fixture actually settled its author question before the
          // distinct read tool. A normalized resolver refusal cannot hide a bad
          // fixture's producer/result inputs behind a fabricated context.
          withNativeReadonlySnapshot(projectPath, (tx) => {
            const record = (table: string, id: number) =>
              JSON.parse(
                tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)!
                  .record,
              );
            const stored = record('entries', Number(questionEntryId)).data,
              producer = stored.root.producer;
            const tool = record('tasks', producer.toolTaskId);
            const result = record('entries', tool.state.outcome.result.entryId);
            qualifyNativeAcceptedToolProducer({
              conversationId: stored.root.conversationId,
              originalRequestId: operation.originalRequestId,
              occurrence: stored.occurrence,
              submissionId: producer.submissionId,
              inputEntryId: stored.root.originalInputEntryId,
              taskId: producer.taskId,
              toolTaskId: producer.toolTaskId,
              paramsHash: producer.paramsHash,
              callArgumentsHash: producer.callArgumentsHash,
              preparedOrigin: stored.root.preparedOrigin,
              submission: record('submissions', producer.submissionId),
              inputEntry: record('entries', stored.root.originalInputEntryId),
              assistant: record('entries', Number(stored.occurrence.sourceMessageId.slice(3))),
              generation: record('tasks', producer.taskId),
              tool,
              result,
            });
            const answerRow = tx.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
              Number(stored.root.conversationId),
              `read-context-answer:${questionEntryId}`,
            );
            const committed = record('entries', JSON.parse(answerRow!.record).entry).data;
            const answer = committed.answer;
            const expectedRef = {
              projectPath,
              sessionId: operation.sessionId,
              conversationId: stored.root.conversationId,
              entryId: questionEntryId,
              questionId: stored.questionId,
              sha256: nativeSourceHash(stored),
            };
            if (
              nativeSourceHash(committed.question) !== nativeSourceHash(expectedRef) ||
              answer.kind !== 'candidate' ||
              stored.candidates[answer.index]?.headline !== answer.text
            )
              throw new Error(
                'TEST accepted author answer no longer names its actual frozen question candidate',
              );
            const message = result.model.find(
              (row: { role?: string; toolCallId?: string }) =>
                row.role === 'toolResult' && row.toolCallId === stored.occurrence.callId,
            );
            if (
              nativeSourceHash(message?.details?.authorAnswer ?? null) !== nativeSourceHash(answer)
            )
              throw new Error(
                `TEST exact accepted answer is not in its own ask_author result:${JSON.stringify(result.model)}`,
              );
          });
          host.captureOriginalRequestBookend({ ...operation, toolOccurrence }).assertCurrent();
          if (configuredWriter) {
            const resolved = await host.ports.readNativeReadContext!({
              ...operation,
              toolOccurrence,
              source: 'ordinary',
            });
            if (resolved.status !== 'qualified')
              throw new Error('TEST configured writer context unavailable');
            let childIndex = 0;
            const ports = {
              ...host.ports,
              createNativeChapterSourceValidator: (
                input: Parameters<
                  NonNullable<typeof host.ports.createNativeChapterSourceValidator>
                >[0],
              ) =>
                createNativeChapterSourceValidator({
                  ...input,
                  readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
                  readReceipts: host.ports.readNativeOperationSourceReceipts!,
                }),
              runNativeChild: async (
                input: Parameters<typeof host.ports.runNativeChild>[0],
                execute: Parameters<typeof host.ports.runNativeChild>[1],
              ) => {
                const isBriefReviewer =
                  input.role === 'brief-reviewer-node' ||
                  input.role === 'brief-reviewer-agent' ||
                  input.childSessionId.includes('brief-reviewer');
                phase = isBriefReviewer
                  ? 'plan-review'
                  : (['local', 'research', 'verify', 'draft', 'declaration'] as const)[
                      childIndex++
                    ];
                try {
                  return await host.ports.runNativeChild(input, async (childCall) => {
                    if (childCall.toolName !== childReadToolId) return execute(childCall);
                    const childOccurrence = {
                      kind: 'live-tool' as const,
                      sourceMessageId: childCall.sourceMessageId,
                      callId: childCall.callId,
                      callIndex: childCall.callIndex,
                      toolName: childCall.toolName,
                    };
                    host
                      .captureOriginalRequestBookend({
                        projectPath,
                        sessionId: input.childSessionId,
                        originalRequestId: input.requestId,
                        toolOccurrence: childOccurrence,
                      })
                      .assertCurrent();
                    try {
                      value = await consume(capturePackageBSourceEvidence, {
                        projectPath,
                        sessionId: input.childSessionId,
                        originalRequestId: input.requestId,
                        toolOccurrence: childOccurrence,
                        episodeId,
                        signal: abort.signal,
                      });
                      if (
                        !value ||
                        typeof value !== 'object' ||
                        !('output' in value) ||
                        typeof value.output !== 'string'
                      )
                        throw new Error(
                          'TEST configured Story consumer omitted its actual response',
                        );
                      const isSourceResponse = (
                        source: typeof value & object,
                      ): source is typeof value &
                        Parameters<typeof linkResearchArchiveDispatchResult>[2] =>
                        'title' in source &&
                        typeof source.title === 'string' &&
                        (!('metadata' in source) ||
                          source.metadata === undefined ||
                          (source.metadata !== null &&
                            typeof source.metadata === 'object' &&
                            !Array.isArray(source.metadata)));
                      if (!isSourceResponse(value))
                        throw new Error(
                          'TEST configured Story consumer omitted its actual response fields',
                        );
                      const result = {
                        output: value.output,
                        ...(value.metadata === undefined ? {} : { metadata: value.metadata }),
                      };
                      if (childReadToolId === readToolId)
                        linkResearchArchiveDispatchResult(
                          readToolId,
                          childCall.args,
                          value,
                          result,
                        );
                      return result;
                    } catch (error) {
                      failure = error;
                      throw error;
                    }
                  });
                } finally {
                  phase = 'parent';
                }
              },
            };
            installGatewayServices({
              gatewayMode: 'compat',
              durableMode: 'off',
              applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
            });
            setExecuteToolFn((toolId, params, context) =>
              handleToolExecute({ toolId, params: params as Record<string, unknown>, ...context }),
            );
            const runtime = createWorkflowRuntime({
              nativeDialogue: ports,
              generate: async () => {
                throw new Error('TEST direct generation forbidden');
              },
            });
            runtime.createSession({
              id: operation.sessionId,
              agentName: 'leader',
              projectPath,
              mode: 'discussion',
            });
            const doc = loadProject(projectPath)!;
            const artifacts = {
              chapter_brief: { goal: 'Consider the accepted disclosure' },
              chapter_brief_input: { episodeId },
              settings_context: '',
              scene_graph: doc.scene_graph,
              episode_outlines: doc.episode_outlines,
            };
            const control = {
              original: { ...operation, toolOccurrence },
              abort: abort.signal,
              readContext: resolved.context,
              basis: {
                version: 1 as const,
                project: readNativeChapterProjectDocument(projectPath),
                style: { state: 'absent' as const },
                world: {
                  state: 'present' as const,
                  projectId: identity.identity.registryId,
                  ...readNativeChapterWorldSource(identity.identity.registryId),
                },
                priorChapters: [],
              },
            };
            await runtime.prepareChapterOperation(operation.sessionId, artifacts, control);
            await runtime.runAgentWithExplicitSystem(
              operation.sessionId,
              'director-agent',
              {},
              { abort: abort.signal, allowedTools: [], maxRounds: 2 },
            );
            const targetChapterId =
              doc.novel?.chapters.find((ch) => ch.id === episodeId)?.id ??
              doc.novel?.chapters[
                doc.episode_outlines?.findIndex((ep) => ep.id === episodeId) ?? -1
              ]?.id ??
              'chapter-2';
            const summary = await runtime.runChapterChain(operation.sessionId, artifacts, {
              abort: abort.signal,
              nativeOperation: control,
              onAccept: (run) => {
                const draft = run.artifacts['draft.initial'] as
                  | { title?: string; text?: string; wordCount?: number }
                  | undefined;
                return {
                  chapterId: targetChapterId,
                  runId: run.runId,
                  candidate: {
                    title: draft?.title ?? 'After the disclosure',
                    content: draft?.text ?? '',
                    wordCount: draft?.wordCount ?? 0,
                  },
                };
              },
            });
            if (summary.status !== 'completed')
              throw new Error(
                'TEST actual configured writer failed:' + JSON.stringify(summary.errors),
              );
          } else
            value = await consume(capturePackageBSourceEvidence, {
              ...operation,
              toolOccurrence,
              episodeId,
              signal: abort.signal,
            });
        } catch (error) {
          failure = error;
        }
        if (
          queryParams &&
          value &&
          typeof value === 'object' &&
          'output' in value &&
          typeof value.output === 'string'
        )
          return {
            output: value.output,
            ...('metadata' in value ? { metadata: value.metadata as Record<string, unknown> } : {}),
          };
        return { output: 'TEST source capture consumed' };
      },
    );
    if (!consumed) throw new Error(`TEST native capture never reached:${JSON.stringify(result)}`);
    if (failure) throw failure;
    if (configuredWriter && result.status !== 'completed')
      throw new Error('TEST configured writer parent did not complete');
    return value as T;
  } finally {
    if (configuredWriter) {
      setExecuteToolFn(undefined);
      __clearGatewayServicesForTest();
      await flushSessionTranscript(operation.sessionId);
      closeAgentDb(projectPath);
    }
    if (route.ports === host.ports) {
      route.afterRead = undefined;
      route.afterSourceUpdateRead = undefined;
      route.afterPromiseRead = undefined;
      route.beforePromiseDelivery = undefined;
      route.afterReadEvent = undefined;
      route.unavailable.clear();
      route.abortRead = undefined;
      route.ports = undefined;
      route.host = undefined;
    }
    await host.close();
  }
}

/** A new native ordinary operation AFTER the publisher has retired. Uses the
 * actual registered manifest and production handler dispatch, without passing
 * historical operation/packet locators into the query. */
export function withPackageBRegisteredPromiseRead(
  projectPath: string,
  episodeId: string,
  selection: ReadContextSelection,
  params: Record<string, unknown> = {},
) {
  const queryParams = { projection: 'actual-progress', episodeId, ...params };
  return withPackageBCaptureRead(
    projectPath,
    episodeId,
    selection,
    async (_capture, request) =>
      handleToolExecute({
        toolId: 'query_promise',
        params: queryParams,
        projectDir: projectPath,
        sessionId: request.sessionId,
        abort: request.signal,
        nativeTurnReference: {
          sessionId: request.sessionId,
          originalRequestId: request.originalRequestId,
          toolOccurrence: request.toolOccurrence,
        },
      }),
    queryParams,
  );
}

/** Same genuine author/question/source route, with query_story's OWN native
 * manifest and live occurrence. A Promise occurrence cannot stand in for it. */
export function withPackageBRegisteredStoryRead(
  projectPath: string,
  episodeId: string,
  selection: ReadContextSelection,
  params: Record<string, unknown>,
) {
  const queryParams = { episodeId, ...params };
  return withPackageBCaptureRead(
    projectPath,
    episodeId,
    selection,
    async (_capture, request) =>
      handleToolExecute({
        toolId: 'query_story',
        params: queryParams,
        projectDir: projectPath,
        sessionId: request.sessionId,
        abort: request.signal,
        nativeTurnReference: {
          sessionId: request.sessionId,
          originalRequestId: request.originalRequestId,
          toolOccurrence: request.toolOccurrence,
        },
      }),
    queryParams,
    'query_story',
  );
}
