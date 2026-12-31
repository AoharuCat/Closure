import { isSafePath } from '@closure/shell-core/core/pathGuard';
import { getCraftKbUserDir } from '@closure/storage-engine/db/craftKbPaths';
import { DOC_SUMMARY_PROMPT } from '@closure/storage-engine/db/docSummary';
import type {
  DocSummaryIndexPublication,
  DocSummaryNativeContext,
  DocSummaryNativeRouter,
} from '@closure/storage-engine/db/docSummaryNativeRoute';
import { consumeNativeEnhancedAttempt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import { nativeEnhancedGoalId, readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  type NativeEnhancedSummaryIntake,
  nativeSummaryBodyHash,
  readNativeEnhancedSummaryIntake,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSummary';
import { parseNativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import type { ClosureDialogueHost } from '../types/publicContracts';
import type {
  Json,
  PiNativeEnhancedGoalConsumer,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { resolve } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';

export function createEnhancedDocSummary(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
) {
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    mutable,
    nativeOwnerContext,
    nativeOwnerReaders,
    now,
    projectPath,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    sourceValidators,
  } = kernel;
  const { captureOriginalRequestBookend, chapterOperationKey, selectedRoleCall } = enhanced;
  const summaryContexts = new WeakMap<
    DocSummaryNativeContext['origin'],
    {
      operation: PiNativeOperationRef;
      toolId: 'setting_md_update' | 'save_craft_doc';
      filePath: string;
      producer: NativeEnhancedSummaryIntake['producer'];
      bindingSha256: string;
      cancelGeneration: number;
      signal: AbortSignal;
    }
  >();
  const summaryBindingHash = (root: ReturnType<typeof exactOperationBindingInTx>) =>
    nativeSourceHash({
      snapshot: root.snapshot,
      block: root.rawBlock,
      revisions: root.revisions,
      conversationId: root.conversationId,
    });
  const summaryOccurrenceInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    intake: NativeEnhancedSummaryIntake,
  ) => {
    const root = exactOperationBindingInTx(host, tx, intake.ref.operation, 'history');
    if (summaryBindingHash(root) !== intake.bindingSha256)
      throw new Error('native-summary-original-binding-changed');
    const authority = host.runtime.authority.adjudicateInTx(
      tx,
      'conversation',
      root.conversationId,
      { actor, expectedProjectPath: projectPath },
    );
    if (!authority.ok || authority.binding.cancelGeneration !== intake.cancelGeneration)
      throw new Error('native-summary-original-authority-changed');
    const row = tx.getSync<{ record: string; status: string }>(
      'SELECT record,status FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(root.conversationId),
      intake.ref.operation.originalRequestId,
    );
    const assistant = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=?',
        Number(intake.occurrence.sourceMessageId.slice(3)),
      )?.record ?? 'null',
    );
    const generation = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', intake.producer.taskId)
        ?.record ?? 'null',
    );
    const call = assistant?.model?.[0]?.content?.filter(
      (part: { type?: string }) => part.type === 'toolCall',
    )[intake.occurrence.callIndex];
    if (
      !row ||
      assistant?.byTaskId !== intake.producer.taskId ||
      String(assistant.conversationId) !== root.conversationId ||
      generation?.kind !== 'pi.generation' ||
      generation.abortRequested !== false ||
      String(generation.conversationId) !== root.conversationId ||
      call?.id !== intake.occurrence.callId ||
      call?.name !== intake.toolId ||
      nativeSourceHash(call.arguments) !== intake.producer.paramsHash
    )
      throw new Error('native-summary-original-producer-changed');
    return { root, occurrence: row.status === 'done' ? undefined : intake.occurrence };
  };
  const prepareNativeDocSummaryContext: ClosureDialogueHost['prepareNativeDocSummaryContext'] =
    async ({ context: ctx, toolId, filePath }) => {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const ref = ctx.nativeTurnReference;
      if (!ref) return undefined;
      if (ref.sessionId !== ctx.sessionId || ref.toolOccurrence?.toolName !== toolId)
        throw new Error('native-summary-original-tool-required');
      const target = resolve(filePath);
      if (toolId === 'setting_md_update') {
        if (!isSafePath(resolve(projectPath, 'settings'), target))
          throw new Error('native-summary-setting-path-denied');
      } else if (!isSafePath(getCraftKbUserDir(), target))
        throw new Error('native-summary-craft-path-denied');
      await ctx.validateReadContext?.();
      const host = await ensureHost();
      const operation = {
        projectPath,
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
      };
      const captured = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(host, tx, operation, false, ref.toolOccurrence);
        const witness = nativeOwnerReaders.readReadContextOperationBindingInTx(
            nativeOwnerContext(host),
            tx,
            operation,
            ref.toolOccurrence,
          ),
          producer = witness.liveProducer;
        if (!producer?.paramsHash) throw new Error('native-summary-original-producer-required');
        const controls = readTurnControls<NativeTurnControls>(
          root.revisions[TURN_CONTROLS_REVISION],
          { projectPath },
        )!;
        if (!controls.toolManifest?.some((tool) => tool.id === toolId))
          throw new Error('native-summary-original-tool-not-enabled');
        const assistant = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(ref.toolOccurrence!.sourceMessageId.slice(3)),
          )?.record ?? 'null',
        );
        const call = assistant?.model?.[0]?.content?.filter(
          (part: { type?: string }) => part.type === 'toolCall',
        )[ref.toolOccurrence!.callIndex];
        const params = { ...ctx.params };
        if (toolId === 'setting_md_update') {
          if (Object.hasOwn(call?.arguments ?? {}, 'autoApply'))
            params.autoApply = call.arguments.autoApply;
          else delete params.autoApply;
        }
        if (nativeSourceHash(params) !== producer.paramsHash)
          throw new Error('native-summary-original-params-mismatch');
        const selection = root.snapshot.roles['setting-summary'];
        if (!selection) return undefined;
        const planId = root.snapshot.planId;
        if (!planId || (ref.runPlan && ref.runPlan.planId !== planId))
          throw new Error('native-summary-original-plan-mismatch');
        const current = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          root.conversationId,
          { actor, expectedProjectPath: projectPath },
        );
        if (!current.ok) throw new Error('native-summary-original-authority-unavailable');
        return {
          root,
          planId,
          producer: {
            taskId: producer.taskId,
            toolTaskId: producer.toolTaskId,
            paramsHash: producer.paramsHash,
          },
          cancelGeneration: current.binding.cancelGeneration,
        };
      });
      if (!captured) return undefined;
      const context: DocSummaryNativeContext = {
        projectPath,
        originalRequestId: ref.originalRequestId,
        origin: Object.freeze({
          sessionId: ref.sessionId,
          originalRequestId: ref.originalRequestId,
          requireNativeParent: true,
          toolOccurrence: Object.freeze(structuredClone(ref.toolOccurrence)),
        }),
        runPlan: { planId: captured.planId },
        abortSignal: ctx.abort,
        enhancedArmed: false,
      };
      summaryContexts.set(context.origin, {
        operation,
        toolId,
        filePath: target,
        producer: captured.producer,
        bindingSha256: summaryBindingHash(captured.root),
        cancelGeneration: captured.cancelGeneration,
        signal: ctx.abort,
      });
      return context;
    };
  const buildEnhancedSummaryConsumer = async (
    host: ProjectHostState,
    intake: NativeEnhancedSummaryIntake,
    publication: DocSummaryIndexPublication,
    signal: AbortSignal,
  ) => {
    const qualify = async () => {
      signal.throwIfAborted();
      const saved = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const value = readNativeEnhancedSummaryIntake(tx, intake.ref);
        if (!value || nativeSourceHash(value) !== nativeSourceHash(intake))
          throw new Error('native-summary-capture-unavailable');
        summaryOccurrenceInTx(host, tx, value);
        return readNativeEnhancedGoalState(tx, intake.ref)?.state;
      });
      if (saved?.publication.status === 'confirmed' && saved.candidate) {
        if (
          !(await publication.validatePublished({
            data: saved.candidate.data as Readonly<Record<string, Json>>,
            receipt: saved.publication.receipt as Json,
          }))
        )
          throw new Error('native-summary-publication-changed');
      } else if (saved?.publicationHistory?.length) {
        const prior = saved.publicationHistory.at(-1)!;
        if (
          !(await publication.preparePublishedRevision?.({
            data: prior.candidate.data as Readonly<Record<string, Json>>,
            candidateSha256: prior.candidate.hash,
            receipt: prior.receipt,
          }))
        )
          throw new Error('native-summary-revision-source-changed');
      } else await publication.assertCurrent();
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      ...publication,
      executeTool: async () => {
        throw new Error('native-summary-original-tool-manifest-empty');
      },
      normal: async (attempt) => {
        await qualify();
        const state = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, intake.ref)?.state,
        );
        if (
          state?.normalAttempts === 1 &&
          attempt.strategy === 'normal' &&
          intake.cachedText !== undefined
        )
          return { kind: 'candidate', data: { summary: intake.cachedText } };
        const current = await host.runtime.adapter.transactionSyncQueued((tx) =>
          summaryOccurrenceInTx(host, tx, intake),
        );
        const answer = await selectedRoleCall(
          host,
          {
            operation: intake.ref.operation,
            source: 'doc-summary',
            role: 'setting-summary',
            invocationKey: `${nativeEnhancedGoalId(intake.ref)}:${state?.normalAttempts ?? 0}`,
            attempt: 1,
            systemPrompt: DOC_SUMMARY_PROMPT,
            userContent: intake.body,
            abort: signal,
            validateSource: qualify,
            ...(current.occurrence ? { toolOccurrence: current.occurrence } : {}),
          },
          {
            kind: 'operation',
            operation: intake.ref.operation,
            role: 'setting-summary',
            ...(current.occurrence ? { toolOccurrence: current.occurrence } : {}),
            ...(attempt.attempt
              ? {
                  enhanced: consumeNativeEnhancedAttempt(
                    attempt.attempt,
                    intake.ref.operation,
                    'setting-summary',
                  ),
                }
              : {}),
          },
        );
        const text = answer.content.replace(/\s*\n+\s*/g, ' ').trim();
        return text
          ? {
              kind: 'candidate',
              data: { summary: text },
              ...(answer.operation ? { operation: answer.operation } : {}),
            }
          : { kind: 'failed' };
      },
    };
    return { consumer, validateSource: qualify };
  };
  const routeNativeDocSummary: DocSummaryNativeRouter = async (input) => {
    assertProject(input.projectPath);
    input.abortSignal.throwIfAborted();
    const captured = summaryContexts.get(input.origin);
    if (
      !captured ||
      captured.signal.aborted ||
      input.originalRequestId !== captured.operation.originalRequestId ||
      input.origin.sessionId !== captured.operation.sessionId ||
      input.origin.originalRequestId !== captured.operation.originalRequestId ||
      resolve(input.target.filePath) !== captured.filePath ||
      input.target.kind !== (captured.toolId === 'setting_md_update' ? 'setting-md' : 'craft-md') ||
      nativeSummaryBodyHash(input.body) !== input.target.bodySha256
    )
      throw new Error('native-summary-original-context-unqualified');
    const host = await ensureHost();
    const root = await host.runtime.adapter.transactionSyncQueued((tx) =>
      exactOperationBindingInTx(host, tx, captured.operation, false, input.origin.toolOccurrence),
    );
    if (summaryBindingHash(root) !== captured.bindingSha256)
      throw new Error('native-summary-original-binding-changed');
    if (input.runPlan.planId !== root.snapshot.planId)
      throw new Error('native-summary-original-context-changed');
    const selection = parseNativeConfiguredRole(root.snapshot.roles['setting-summary']);
    if (
      selection.modelRef.keyId !== input.model.keyId ||
      selection.modelRef.modelId !== input.model.modelId
    )
      throw new Error('native-summary-frozen-model-changed');
    // Background best-effort document summaries stay decoupled from closure_pi_enhanced_goals
    // even when enhancedGeneration / safetyRefusalFallback is enabled on the session.
    const answer = await selectedRoleCall(
      host,
      {
        operation: captured.operation,
        role: 'setting-summary',
        source: 'doc-summary',
        invocationKey: nativeSourceHash(input.target),
        attempt: 1,
        systemPrompt: DOC_SUMMARY_PROMPT,
        userContent: input.body,
        abort: input.abortSignal,
        validateSource: () => input.indexPublication.assertCurrent(),
        toolOccurrence: input.origin.toolOccurrence,
      },
      {
        kind: 'operation',
        operation: captured.operation,
        role: 'setting-summary',
        toolOccurrence: input.origin.toolOccurrence,
      },
    );
    return { kind: 'candidate', text: answer.content };
  };
  return {
    summaryBindingHash,
    summaryOccurrenceInTx,
    prepareNativeDocSummaryContext,
    buildEnhancedSummaryConsumer,
    routeNativeDocSummary,
  };
}
