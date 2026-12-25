import {
  AtlasReadWork,
  captureAtlasSyncCoverage,
  qualifyAtlasSyncSource,
} from '../../atlasHostProxy';
import {
  atlasSyncProposedResultSchema,
  atlasSyncRetainedReviewSchema,
  captureAtlasSyncProducerInTx,
  readNativeAtlasSyncReviewInTx,
  resolveAtlasSyncProposalInTx,
  stableReviewTask,
} from '../../nativeAtlasSyncReview';
import type { NativeEnhancedConversationReceipt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import {
  installNativeEnhancedResearchReportSchema,
  type NativeEnhancedResearchReportIntake,
  readNativeEnhancedResearchReportIntake,
  writeNativeEnhancedResearchReportIntake,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedResearchReport';
import { parseNativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash, nativeSourceJson } from '../../nativeOperationTool';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { readNativeResearchManifest as reopenNativeResearchManifest } from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readWorkbenchChildRound, readWorkbenchChildRoundAction } from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import type { DiscussionClaimOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import { sessionRefusal } from '../types/ownerGuards';
import {
  atlasSyncCommandSchema,
  atlasSyncProposeParamsSchema,
  type Json,
  workbenchChildRoundActionInputSchema,
  workbenchChildRoundTargetInputSchema,
} from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import type { HostWorkflowSupport } from '../workflow/createWorkflowSupport';

export function createResearchAndAtlasPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'runNativeEnhancedResearchReport'
  | 'restoreNativeEnhancedResearchReport'
  | 'restoreNativeEnhancedDialogue'
  | 'proposeNativeAtlasSync'
  | 'prepareNativeAtlasSyncReviewChild'
  | 'readNativeAtlasSyncReview'
  | 'completeNativeAtlasSyncReview'
  | 'applyNativeAtlasSync'
  | 'captureNativeResearchManifest'
  | 'readNativeResearchManifest'
  | 'readNativeSourceUpdateAxisCompletions'
  | 'readNativeSourceUpdatePublication'
  | 'readNativeWorkbenchChildRoundAction'
  | 'readNativeWorkbenchChildRoundTarget'
> &
  HostWorkflowSupport['discussionPlans']['methods'] {
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    late,
    mutable,
    projectPath,
  } = deps.kernel;
  const {
    readConfiguredOriginInTx,
    researchReportInTx,
    restoreEnhancedDialogue,
    restoreResearchReport,
  } = deps.enhanced;
  const {
    atlasSyncHeld,
    atlasSyncLive,
    atlasSyncSource,
    captureResearchManifest,
    discussionPlans,
    readSourceUpdateAxisCompletions,
    readSourceUpdatePublication,
    researchReadGuards,
  } = deps.workflow;
  return {
    async runNativeEnhancedResearchReport(input, runner) {
      assertProject(input.operation.projectPath);
      input.abort.throwIfAborted();
      const host = await ensureHost();
      const intake = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          false,
          input.toolOccurrence,
        );
        if (!root.snapshot.enhancedGeneration) return undefined;
        if (input.toolOccurrence.toolName !== 'dispatch_researcher')
          throw new Error('native-enhanced-research-report-dispatch-required');
        readConfiguredOriginInTx(host, tx, {
          kind: 'operation',
          operation: input.operation,
          role: 'research-report',
          toolOccurrence: input.toolOccurrence,
        });
        for (const role of ['search-boost-searcher-agent', 'search-boost-summarizer-agent'])
          if (!root.snapshot.roles[role])
            throw new Error('native-enhanced-research-report-role-unavailable');
        const assistant = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(input.toolOccurrence.sourceMessageId.slice(3)),
          )?.record ?? 'null',
        );
        const call = assistant?.model?.[0]?.content?.filter(
          (part: { type: string }) => part.type === 'toolCall',
        )[input.toolOccurrence.callIndex];
        const params = call?.arguments;
        if (
          call?.id !== input.toolOccurrence.callId ||
          call.name !== 'dispatch_researcher' ||
          !isPlainObject(params) ||
          typeof params.researchQuestion !== 'string' ||
          (!params.workflow && (!Array.isArray(params.tasks) || params.tasks.length === 0))
        )
          throw new Error('native-enhanced-research-report-arguments-unavailable');
        const binding = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          root.conversationId,
          input.operation.originalRequestId,
        );
        if (!binding) throw new Error('native-enhanced-research-report-binding-unavailable');
        const ref = {
          operation: input.operation,
          goalKey: `research-report:${nativeSourceHash(input.toolOccurrence)}`,
        };
        const captured: NativeEnhancedResearchReportIntake = {
          version: 1,
          ref,
          occurrence: input.toolOccurrence,
          params: structuredClone(params) as Record<string, Json>,
          bindingSha256: nativeSourceHash(JSON.parse(binding.binding_json)),
          original: JSON.stringify({
            systemPrompt:
              'Complete the original authorized finite research dispatch and deliver its complete evidence report. Preserve the supplied workflow, tasks, source constraints, alternatives and negations. Unverified normal drafts and solver history are private.',
            content: JSON.stringify(params),
            history: [],
          }),
        };
        installNativeEnhancedResearchReportSchema(tx);
        writeNativeEnhancedResearchReportIntake(tx, captured);
        return captured;
      });
      if (!intake) return undefined;
      const descriptor = {
        ref: intake.ref,
        family: 'research' as const,
        role: 'research-report',
        fields: [{ name: 'content', type: 'string' as const }],
        materials: [],
        toolOccurrence: intake.occurrence,
      };
      const restored = await restoreResearchReport(host, descriptor, input.abort, runner);
      const goal = await late.ports.runNativeEnhancedGoal!(
        { ...descriptor, abort: input.abort, validateSource: restored.validateSource },
        restored.consumer,
      );
      if (!goal.view.completed || goal.view.publication !== 'confirmed' || !goal.receipt)
        throw new Error('native-enhanced-dialogue-goal-pending', { cause: goal });
      const published = goal.receipt as unknown as NativeEnhancedConversationReceipt;
      const entry = await host.runtime.adapter.get<{ record: string }>(
        'SELECT record FROM entries WHERE id=? AND conversation_id=?',
        published.entryId,
        Number(published.conversationId),
      );
      const data = entry ? JSON.parse(entry.record).data : undefined;
      if (data?.publication !== 'tool-report' || typeof data.content !== 'string')
        throw new Error('native-enhanced-research-report-released-content-unavailable');
      return { content: data.content, ref: intake.ref, receipt: goal.receipt };
    },
    async restoreNativeEnhancedResearchReport(input, signal, prepareRunner) {
      assertProject(input.ref.operation.projectPath);
      signal.throwIfAborted();
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
        installNativeEnhancedResearchReportSchema(tx);
        const intake = readNativeEnhancedResearchReportIntake(tx, input.ref);
        if (!intake) throw new Error('native-enhanced-research-report-intake-unavailable');
        const root = researchReportInTx(host, tx, intake);
        return {
          operation: intake.ref.operation,
          toolOccurrence: intake.occurrence,
          params: intake.params,
          modelRef: parseNativeConfiguredRole(root.snapshot.roles['research-report']).modelRef,
        };
      });
      const runner = await prepareRunner(original);
      return restoreResearchReport(host, input, signal, runner);
    },
    async restoreNativeEnhancedDialogue(input, signal, tools) {
      assertProject(input.ref.operation.projectPath);
      signal.throwIfAborted();
      return restoreEnhancedDialogue(await ensureHost(), input, signal, tools, undefined, {
        emitPublishedAssistant: true,
      });
    },
    async proposeNativeAtlasSync(input) {
      const work = new AtlasReadWork(input.signal),
        held = await atlasSyncLive(input, 'atlas_sync_propose', work);
      const params = atlasSyncProposeParamsSchema.parse(input.params);
      const producer = withNativeReadonlySnapshot(projectPath, (tx) =>
        captureAtlasSyncProducerInTx(tx, held.original, params, work),
      );
      const command = atlasSyncCommandSchema.parse({
        ...params.edit,
        projectId: held.native.projectId,
        actor: { id: actor, kind: 'ai' as const },
        operationId: `atlas-sync:${nativeSourceHash({ operation: input.operation, occurrence: input.toolOccurrence })}`,
      });
      const source = await qualifyAtlasSyncSource({
        installation: held.native,
        command,
        selection: params.selection,
        readAcceptedPublication: held.publication,
        work,
      });
      held.assertHeld();
      source.assertSourcesCurrent();
      const selection = {
        operation: input.operation,
        occurrence: input.toolOccurrence,
        commandSha256: source.proposal.commandSha256,
        basisSha256: source.proposal.basisSha256,
      };
      const result = atlasSyncProposedResultSchema.parse({
        kind: 'atlas-sync-proposed',
        version: 1,
        proposal: source.proposal,
        selection,
        producer,
      });
      return { selection: result.selection, result: nativeSourceJson(result) };
    },
    async prepareNativeAtlasSyncReviewChild(input) {
      const work = new AtlasReadWork(input.signal),
        held = await atlasSyncLive(input, 'atlas_sync_review', work);
      if (nativeSourceHash(input.selection.operation) !== nativeSourceHash(input.operation))
        throw new Error('native-atlas-sync-same-parent-required');
      const resolved = withNativeReadonlySnapshot(projectPath, (tx) => {
        captureAtlasSyncProducerInTx(tx, held.original, { proposal: input.selection }, work);
        readConfiguredOriginInTx(held.held, tx, {
          kind: 'operation',
          operation: input.operation,
          role: 'atlas-sync-review-agent',
          toolOccurrence: input.toolOccurrence,
        });
        return resolveAtlasSyncProposalInTx(tx, input.selection, work);
      });
      const source = await qualifyAtlasSyncSource({
        installation: held.native,
        command: resolved.proposal.command,
        selection: resolved.proposal.selection,
        readAcceptedPublication: held.publication,
        work,
      });
      if (nativeSourceHash(source.proposal) !== nativeSourceHash(resolved.proposal))
        throw new Error('native-atlas-sync-proposal-stale');
      const coverage = captureAtlasSyncCoverage(source);
      held.assertHeld();
      source.assertSourcesCurrent();
      return {
        operation: {
          ref: input.operation,
          role: 'atlas-sync-review-agent',
          source: 'atlas-sync-review',
          invocationKey: `atlas-sync-review:${input.childSessionId}`,
          attempt: 1,
          toolOccurrence: input.toolOccurrence,
          validateSource: async () => {
            held.assertHeld();
            held.validateParentRequest();
          },
        },
        request: { proposal: resolved.locator },
        promptVars: { atlasSyncInput: stableReviewTask(source.proposal, coverage) },
      };
    },
    async readNativeAtlasSyncReview(input) {
      const prepared = await atlasSyncSource(input);
      prepared.assertHeld();
      const result = withNativeReadonlySnapshot(projectPath, (tx) =>
        readNativeAtlasSyncReviewInTx(tx, input, prepared.work, prepared.source),
      );
      prepared.assertHeld();
      prepared.source.assertSourcesCurrent();
      return result;
    },
    async completeNativeAtlasSyncReview(input) {
      const work = new AtlasReadWork(input.signal),
        held = await atlasSyncLive(input, 'atlas_sync_review', work);
      const resolved = withNativeReadonlySnapshot(projectPath, (tx) =>
        resolveAtlasSyncProposalInTx(tx, input.selection, work),
      );
      if (
        nativeSourceHash(input.selection.operation) !== nativeSourceHash(input.operation) ||
        nativeSourceHash(input.child.operation) !== nativeSourceHash(input.operation)
      )
        throw new Error('native-atlas-sync-same-parent-required');
      const source = await qualifyAtlasSyncSource({
        installation: held.native,
        command: resolved.proposal.command,
        selection: resolved.proposal.selection,
        readAcceptedPublication: held.publication,
        work,
      });
      held.assertHeld();
      held.original.assertCurrent();
      const result = withNativeReadonlySnapshot(projectPath, (tx) => {
        const producer = captureAtlasSyncProducerInTx(
          tx,
          held.original,
          { proposal: input.selection },
          work,
        );
        const review = readNativeAtlasSyncReviewInTx(
          tx,
          { proposal: resolved.locator, child: input.child },
          work,
          source,
        );
        return atlasSyncRetainedReviewSchema.parse({
          kind: 'atlas-sync-review',
          version: 1,
          proposal: resolved.locator,
          child: input.child,
          review,
          producer,
        });
      });
      held.assertHeld();
      source.assertSourcesCurrent();
      return nativeSourceJson(result);
    },
    async applyNativeAtlasSync(input) {
      assertProject(input.operation.projectPath);
      if (input.toolOccurrence.toolName !== 'atlas_sync_apply')
        throw new Error('native-atlas-sync-apply-purpose');
      const held = atlasSyncHeld(input.signal);
      // Receipt lookup stays first. Only the fresh source branch below creates
      // a parent-scoped read installation after captureParent(work) succeeds.
      const native = held.installNative(held.assertHeld);
      const result = await native.executeSyncChange(
        {
          projectDir: projectPath,
          sessionId: input.operation.sessionId,
          nativeTurnReference: {
            sessionId: input.operation.sessionId,
            originalRequestId: input.operation.originalRequestId,
            toolOccurrence: input.toolOccurrence,
          },
          params: { proposal: input.selection, review: input.review },
          abort: input.signal,
        },
        async (work) => {
          const live = await atlasSyncLive(input, 'atlas_sync_apply', work);
          return { original: live.original, openAuthoredRead: live.native.openAuthoredRead };
        },
        held.publication,
      );
      return nativeSourceJson(result);
    },
    captureNativeResearchManifest: captureResearchManifest,
    async readNativeResearchManifest(locator) {
      assertProject(locator.operation.projectPath);
      assertProject(locator.phaseOperation.projectPath);
      if (!mutable.state || mutable.state.closed)
        throw new Error('native-research-owner-unavailable');
      return reopenNativeResearchManifest(locator, researchReadGuards);
    },
    readNativeSourceUpdateAxisCompletions: readSourceUpdateAxisCompletions,
    readNativeSourceUpdatePublication: readSourceUpdatePublication,
    ...discussionPlans.methods,
    async readNativeWorkbenchChildRoundAction(input) {
      input = workbenchChildRoundActionInputSchema.parse(input);
      assertProject(input.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
          projectPath,
          input.sessionId,
        );
        return readWorkbenchChildRoundAction(
          tx,
          projectPath,
          actor,
          input,
          maps.length === 1 && host.activeTurns.has(maps[0].conversation_id),
          (claim) => discussionPlans.history(tx, claim as DiscussionClaimOrigin),
        );
      });
    },
    async readNativeWorkbenchChildRoundTarget(input) {
      input = workbenchChildRoundTargetInputSchema.parse(input);
      assertProject(input.projectPath);
      if (
        input.operation &&
        (input.operation.projectPath !== projectPath ||
          input.operation.sessionId !== input.sessionId)
      )
        return sessionRefusal('workbench-child-round-foreign-operation');
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued(
        (tx) =>
          readWorkbenchChildRound(tx, projectPath, actor, {
            parentSessionId: input.parentSessionId,
            sessionId: input.sessionId,
            requestId: input.operation?.originalRequestId,
          }).target,
      );
    },
  };
}
