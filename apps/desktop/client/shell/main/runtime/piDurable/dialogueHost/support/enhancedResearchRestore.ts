import { withdrawStaleQueuedCompactions } from '@closure/pi-runtime-host/runtime/piDurable/compactionInboxHygiene';
import {
  consumeNativeEnhancedAttempt,
  issueNativeEnhancedAttempt,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import type { NativeEnhancedConversationReceipt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  installNativeEnhancedResearchReportSchema,
  type NativeEnhancedResearchReportIntake,
  readNativeEnhancedResearchReportIntake,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedResearchReport';
import { OPERATION_ORIGIN_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import { isPlainObject, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ProjectHostState } from '../types/internalHostState';
import { type ConfiguredOrigin, nativeId } from '../types/ownerGuards';
import type {
  Json,
  NativeDialoguePorts,
  PiNativeEnhancedGoalConsumer,
  PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { createEnhancedConversationLifecycle } from './enhancedConversationLifecycle';

export function createEnhancedResearchRestore(
  kernel: HostKernel,
  deps: {
    enhancedConversationService: ReturnType<
      typeof createEnhancedConversationLifecycle
    >['enhancedConversationService'];
  },
) {
  const {
    actor,
    assertProject,
    exactOperationBindingInTx,
    late,
    now,
    projectPath,
    readNativeAuthorityChainInTx,
  } = kernel;
  const { enhancedConversationService } = deps;
  type ResearchReportRunner = Parameters<
    NonNullable<NativeDialoguePorts['runNativeEnhancedResearchReport']>
  >[1];
  const researchReportInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    intake: NativeEnhancedResearchReportIntake,
  ) => {
    const root = exactOperationBindingInTx(host, tx, intake.ref.operation, 'history');
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      root.conversationId,
      intake.ref.operation.originalRequestId,
    );
    if (
      !root.snapshot.enhancedGeneration ||
      !root.snapshot.roles['research-report'] ||
      !binding ||
      nativeSourceHash(JSON.parse(binding.binding_json)) !== intake.bindingSha256 ||
      intake.ref.goalKey !== `research-report:${nativeSourceHash(intake.occurrence)}`
    )
      throw new Error('native-enhanced-research-report-original-changed');
    const assistant = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=?',
        Number(intake.occurrence.sourceMessageId.slice(3)),
      )?.record ?? 'null',
    );
    const call = assistant?.model?.[0]?.content?.filter(
      (part: { type: string }) => part.type === 'toolCall',
    )[intake.occurrence.callIndex];
    if (
      assistant?.kind !== 'pi.assistant' ||
      String(assistant.conversationId) !== root.conversationId ||
      call?.name !== 'dispatch_researcher' ||
      call.id !== intake.occurrence.callId ||
      nativeSourceHash(call.arguments) !== nativeSourceHash(intake.params)
    )
      throw new Error('native-enhanced-research-report-occurrence-changed');
    return root;
  };
  const restoreResearchReport = async (
    host: ProjectHostState,
    input: Omit<PiNativeEnhancedGoalRunInput, 'abort' | 'validateSource'>,
    signal: AbortSignal,
    runner: ResearchReportRunner,
  ) => {
    if (
      input.family !== 'research' ||
      input.role !== 'research-report' ||
      input.fields.length !== 1 ||
      input.fields[0]?.name !== 'content' ||
      input.fields[0]?.type !== 'string' ||
      input.materials.length !== 0
    )
      throw new Error('native-enhanced-research-report-locator-invalid');
    const intake = await host.runtime.adapter.transactionSyncQueued((tx) => {
      installNativeEnhancedResearchReportSchema(tx);
      const saved = readNativeEnhancedResearchReportIntake(tx, input.ref);
      if (!saved || nativeSourceHash(saved.occurrence) !== nativeSourceHash(input.toolOccurrence))
        throw new Error('native-enhanced-research-report-intake-unavailable');
      researchReportInTx(host, tx, saved);
      return saved;
    });
    const validateSource = async () => {
      signal.throwIfAborted();
      await host.runtime.adapter.transactionSyncQueued((tx) =>
        researchReportInTx(host, tx, intake),
      );
    };
    const root = await host.runtime.adapter.transactionSyncQueued((tx) =>
      researchReportInTx(host, tx, intake),
    );
    const service = await enhancedConversationService(host);
    const conversation = await host.runtime.harness.conversation(
      nativeId(root.conversationId) as ConversationId,
      host.context,
    );
    if (!conversation) throw new Error('native-enhanced-research-report-conversation-unavailable');
    const receipt = (value: Json): NativeEnhancedConversationReceipt | undefined =>
      isPlainObject(value) &&
      value.kind === 'native-enhanced-conversation-publication' &&
      value.version === 1 &&
      nativeSourceHash(value.ref) === nativeSourceHash(input.ref)
        ? (value as unknown as NativeEnhancedConversationReceipt)
        : undefined;
    const consumer: PiNativeEnhancedGoalConsumer = {
      executeTool: runner.executeTool,
      resolveTools: runner.resolveTools,
      ...(runner.prepareSolverTools ? { prepareSolverTools: runner.prepareSolverTools } : {}),
      async normal(attempt) {
        await validateSource();
        const selected = attempt.attempt
          ? consumeNativeEnhancedAttempt(attempt.attempt, input.ref.operation, input.role)
          : { version: 1 as const, ref: input.ref, role: input.role, phase: 'normal' as const };
        const answer = await runner.normal({
          strategy: attempt.strategy,
          attempts: {
            'search-boost-searcher-agent': issueNativeEnhancedAttempt({
              ...selected,
              role: 'search-boost-searcher-agent',
            }),
            'search-boost-summarizer-agent': issueNativeEnhancedAttempt({
              ...selected,
              role: 'search-boost-summarizer-agent',
            }),
          },
        });
        await validateSource();
        if (answer.kind === 'candidate') {
          if (!answer.operation)
            throw new Error('native-enhanced-research-report-member-unavailable');
          await host.runtime.adapter.transactionSyncQueued((tx) => {
            const member = exactOperationBindingInTx(host, tx, answer.operation!, 'history');
            const origin = JSON.parse(
              member.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
            ) as ConfiguredOrigin;
            if (
              member.snapshot.rootSource !== 'research-report-member' ||
              origin.kind !== 'operation' ||
              !origin.enhanced ||
              nativeSourceHash(origin.enhanced.ref) !== nativeSourceHash(input.ref) ||
              !sameRunBudgetBindingBlock(member.rawBlock, root.rawBlock)
            )
              throw new Error('native-enhanced-research-report-member-mismatch');
          });
          await service.stage({ ref: input.ref, operation: answer.operation });
        }
        return answer;
      },
      async publish({ data, candidateSha256 }) {
        await validateSource();
        const state = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, input.ref)?.state,
        );
        if (
          state?.publication.status !== 'dispatching' ||
          state.candidate?.hash !== candidateSha256 ||
          typeof data.content !== 'string' ||
          Object.keys(data).length !== 1
        )
          throw new Error('native-enhanced-research-report-candidate-not-dispatching');
        const previous = state.publicationHistory?.at(-1)?.receipt;
        const prior = previous === undefined ? undefined : receipt(previous);
        if (previous !== undefined && !prior)
          throw new Error('native-enhanced-research-report-previous-receipt-invalid');
        await withdrawStaleQueuedCompactions(host.runtime, conversation.id, host.context, now());
        const published = await service.publish(
          {
            ref: input.ref,
            data: { content: data.content },
            candidateSha256,
            publication: 'tool-report',
            ...(prior ? { previousReceipt: prior } : {}),
          },
          conversation,
          host.context,
        );
        if (published.status !== 'confirmed')
          throw new Error('native-enhanced-research-report-publication-unknown', {
            cause: published.cause,
          });
        return published.receipt as unknown as Json;
      },
      async validatePublished({ data, receipt: value }) {
        const actual = receipt(value);
        return (
          !!actual &&
          (
            await service.readPublication({
              ref: input.ref,
              candidateSha256: nativeSourceHash(data),
              receipt: actual,
            })
          ).status === 'confirmed'
        );
      },
      async reconcilePublication({ candidateSha256 }) {
        const actual = await service.readPublication({ ref: input.ref, candidateSha256 });
        return actual.status === 'confirmed'
          ? { status: 'confirmed', receipt: actual.receipt as unknown as Json }
          : { status: 'unknown' };
      },
      async preparePublishedRevision({ candidateSha256, receipt: value }) {
        const actual = receipt(value);
        return (
          !!actual &&
          service.preparePublishedRevision({ ref: input.ref, candidateSha256, receipt: actual })
        );
      },
    };
    return { validateSource, consumer };
  };
  return { researchReportInTx, restoreResearchReport };
}
